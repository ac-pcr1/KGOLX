// Panel v2: shared shell for every Studio design.
// The Studio control page is the main page (it goes into the control rooms), with a view switch:
// TILES (default), RUNDOWN, STREAM DECK, all over the same live state; each panel remembers its view.
// Operators see Studio, B Studios and Log. Edit, Patch, Groups, Palettes, sACN and Setup are for the programmer:
// they are not on the operator nav at all, open only from /setup with the shared programmer PIN (the controller checks
// the key on every Setup and look-editing call, not just the screens). A view file sets LX.designs.<id> = (root, lx) => {...}.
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
        const key = window.LX?.prog?.key;
        const r = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(key ? { 'x-lx-programmer': key } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const ct = r.headers.get('content-type') || '';
        const out = ct.includes('json') ? await r.json() : await r.text();
        if (r.status === 403 && out && out.programmer === false && window.LX?.prog?.ok) window.LX.lockProgrammer(out.message);
        return out;
      },
      onMessage(f) { listeners.push(f); },
    };
  })();
  const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
  const session = { get(k) { try { return sessionStorage.getItem(k); } catch { return null; } }, set(k, v) { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch {} } };
  // Programmer mode: entered only from /setup (or a page built for it) with the shared PIN; the session the
  // controller gives back lives for this browser tab only and ends after a while without Setup work, or on LOCK.
  const progEntry = document.body?.dataset.mode === 'programmer' || /\/setup\/?$/.test(location.pathname) || location.hash === '#setup';

  // ---------- state ----------
  const lx = {
    $, h, backend, store,
    state: null, levels: {}, health: {}, connected: true, events: [],
    page: document.body?.dataset.start || (progEntry ? 'unlock' : store.get('lx2.page')) || 'studio', // /setup opens on the unlock page
    view: document.body?.dataset.view || store.get('lx2.view') || 'touch',
    designs: {},
    prog: { entry: progEntry, key: progEntry ? session.get('lx2.prog') : null, ok: !!(backend.demo && progEntry) },
    get studio() { return lx.state?.spaces.find(s => s.id === lx.state?.panel?.studio) || lx.state?.spaces[0]; },
    space: id => lx.state?.spaces.find(s => s.id === id),
    label(S, name) { return S?.looks.find(l => l.name === name)?.label || name; },
  };
  window.LX = lx;
  const pages = {};
  lx.addPage = (id, label, fn, opts = {}) => { pages[id] = { id, label, fn, ...opts }; };

  backend.onMessage(m => {
    if (m.type === 'rig') { lx.rigTag = (lx.rigTag || 0) + 1; lx.onRig?.forEach(f => f(m)); schedule(); }
    else if (m.type === 'state') { lx.state = m.state; lx.connected = true; schedule(); }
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
  // Dialog with several answers: buttons is [[value, label, cls], ...]; Esc or the first button cancels.
  lx.choose = (text, buttons) => new Promise(res => {
    const d = h('dialog', {}, h('div', { class: 'm' }, text),
      h('menu', {}, buttons.map(([v, l, c]) => h('button', { class: c || '', onclick: () => d.close(v) }, l))));
    d.onclose = () => { res(d.returnValue || buttons[0][0]); d.remove(); };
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
  const NAV = [['studio', 'STUDIO'], ['spaces', 'B STUDIOS'], ['log', 'LOG']];
  const PROG_NAV = [['studio', 'STUDIO'], ['spaces', 'B STUDIOS'], ['edit', 'EDIT'], ['patch', 'PATCH'], ['groups', 'GROUPS'], ['palettes', 'PALETTES'], ['playback', 'PLAYBACK'], ['tally', 'TALLY'], ['sacn', 'sACN'], ['setup', 'CONFIG'], ['log', 'LOG']];
  const PROG_PAGES = new Set(['edit', 'patch', 'groups', 'palettes', 'playback', 'tally', 'sacn', 'setup']);
  lx.lockProgrammer = (msg, { tellServer = false } = {}) => {
    if (backend.demo) return;
    if (tellServer && lx.prog.key) backend.call('POST', '/api/setup/lock', {}).catch(() => {});
    if (lx.page === 'edit') pages.edit.leave?.();
    lx.prog.ok = false; lx.prog.key = null; session.set('lx2.prog', null); built = false;
    if (msg) lx.toast(String(msg).toUpperCase(), true);
    go(lx.prog.entry ? 'unlock' : 'studio');
  };
  let built = false;
  function build() {
    // Name, colour and logo come from the station profile; nothing here names a station.
    const prod = lx.state?.product || {};
    const title = lx.state?.panel?.title || prod.name || lx.state?.controller || 'Studio LX';
    if (prod.colour) document.documentElement.style.setProperty('--brand', prod.colour);
    document.title = `${title} · ${lx.prog.entry ? 'Setup' : 'Studio'}${backend.demo ? ' (demo)' : ''}`;
    const nav = lx.prog.ok ? PROG_NAV : NAV;
    document.body.replaceChildren(
      h('div', { id: 'top' },
        h('span', { class: 'brand', title }, prod.logo ? h('img', { class: 'logo', src: prod.logo, alt: title }) : title), // the logo carries the name
        h('span', { class: 'stn' }, lx.state?.station?.name || ''),
        h('nav', { id: 'nav' }, nav.map(([id, l]) => h('button', { 'data-p': id, onclick: () => go(id) }, l)),
          backend.demo ? null : h('a', { class: 'navlink', href: '/status', target: '_blank', title: 'Read-only status: sACN sources and priorities, which copy leads, inputs, tally and what each trigger fired' }, 'STATUS'),
          lx.prog.ok && !backend.demo ? h('button', { class: 'lock', title: 'Leave programmer mode on this tab', onclick: () => lx.lockProgrammer(null, { tellServer: true }) }, 'LOCK') : null),
        h('div', { id: 'stat' }),
        lx.prog.ok ? h('span', { id: 'prog', title: 'Programmer mode: Setup screens open on this tab' }, 'PROGRAMMER') : null,
        backend.demo ? h('span', { id: 'demo' }, 'DEMO') : null),
      h('div', { id: 'page' }));
    built = true;
  }
  // Check a saved programmer session once on load (a /setup tab that was already unlocked).
  if (lx.prog.entry && lx.prog.key && !backend.demo) backend.call('GET', '/api/setup/whoami').then(r => { lx.prog.ok = !!r?.programmer; if (!lx.prog.ok) session.set('lx2.prog', null); built = false; schedule(); });
  function go(id) { if (lx.page === 'edit' && id !== 'edit') pages.edit.leave?.(); lx.page = id; store.set('lx2.page', id); const r = $('#page'); if (r) { delete r.dataset.u; delete r.dataset.p; delete r.dataset.v; } render(true); }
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
    if (PROG_PAGES.has(lx.page) && !lx.prog.ok) lx.page = lx.prog.entry ? 'unlock' : 'studio';
    if (lx.page === 'unlock' && (lx.prog.ok || !lx.prog.entry)) lx.page = lx.prog.ok ? (document.body?.dataset.start || 'patch') : 'studio';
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
  const VIEWS = [['touch', 'TILES'], ['rundown', 'RUNDOWN'], ['deck', 'STREAM DECK']];
  lx.setView = id => { lx.view = id; store.set('lx2.view', id); go('studio'); };
  lx.viewSwitch = () => h('div', { class: 'seg vw' }, h('span', { class: 'mut' }, 'VIEW'),
    VIEWS.filter(([id]) => lx.designs[id]).map(([id, l]) => h('button', { class: lx.view === id ? 'sel' : '', onclick: () => lx.setView(id) }, l)));
  lx.studioBar = (S, opts = {}) => h('div', { class: 'sbar' + (S.onAir ? ' air' : '') },
    h('div', { class: 'sname' }, (S.name || 'STUDIO').toUpperCase()),
    h('span', { class: 'tag' }, 'BROADCAST DAY · NO AUTO-RESET'),
    S.preview ? h('span', { class: 'tag prev' }, 'PREVIEW') : null,
    S.chase ? h('span', { class: 'tag hit' }, `FX ${S.chase.label.toUpperCase()}${S.chase.remainingSec != null ? ` ${S.chase.remainingSec}s` : " LOOP"}`) : null,
    h('div', { class: 'stack' }, h('span', { class: 'mut' }, 'LIVE '), S.look && S.look !== 'off' ? (S.lookLabel || lx.label(S, S.look)) : 'BLACKOUT'),
    h('div', { class: 'bar fade' }, h('i', { style: { width: `${Math.round((S.fadeProgress ?? 1) * 100)}%` } })),
    S.chase ? h('button', { onclick: () => lx.stopHit(S.id) }, 'STOP FX') : null,
    lx.viewSwitch(),
    opts.noAir ? null : h('button', { class: 'airbtn' + (S.onAir ? ' on' : ''), onclick: () => lx.onAir(S.id, !S.onAir) }, S.onAir ? 'ON AIR · LOCKED' : 'ON AIR'));
  // A look's playback setting, when it isn't the normal one: P8 for priority 8, HTP for highest takes precedence.
  lx.pbTag = (S, name) => {
    const l = S?.looks?.find(x => x.name === name);
    if (!l) return '';
    return [l.priority != null && l.priority !== 5 ? `P${l.priority}` : '', l.intensity === 'htp' ? 'HTP' : ''].filter(Boolean).join(' ');
  };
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
    const v = lx.designs[lx.view] ? lx.view : VIEWS.map(([id]) => id).find(id => lx.designs[id]);
    if (!v) { root.replaceChildren(h('div', { class: 'pad dim' }, 'NO VIEW LOADED')); return; }
    if (root.dataset.v !== v) { root.dataset.v = v; root.replaceChildren(); }
    lx.designs[v](root, lx);
  }, { onLevels: () => lx.studioLevels?.() });

  // Live output in Eos data colours, against the last value seen: rising blue, falling green, a steady value keeps
  // the colour of its last move, steady with no move seen is tracked magenta, zero is grey. Lighter while moving.
  const dirs = new Map();
  lx.liveClass = (key, v) => {
    const d = dirs.get(key), now = Date.now();
    let c = d ? d.c : 'd-trk', t = d ? d.t : 0;
    if (d && v !== d.v) { c = v > d.v ? 'd-up' : 'd-down'; t = now; }
    dirs.set(key, { v, c, t });
    return v ? c + (now - t < 600 ? ' mv' : '') : 'd-def';
  };

  // ---------- SPACES: every non-studio space on one page ----------
  lx.addPage('spaces', 'SPACES', (root) => {
    const list = lx.state.spaces.filter(s => s.id !== lx.studio.id);
    root.replaceChildren(h('div', { class: 'pad' },
      h('div', { class: 'hd' }, 'B STUDIOS', h('span', { class: 'r' }, 'AUTO-RESET WHEN IDLE')),
      h('div', { class: 'spaces' }, list.map(S => {
        const off = !S.look || S.look === 'off';
        const so = S.shutoff;
        return h('div', { class: 'sp' + (S.onAir ? ' air' : '') + (S.onAir ? ' locked' : '') },
          h('div', { class: 'n' }, S.name, S.onAir ? h('span', { class: 'tag air' }, 'ON AIR') : off ? h('span', { class: 'tag' }, 'OFF') : h('span', { class: 'tag live' }, 'LIVE')),
          h('div', { class: 'dim m', style: { fontSize: '11px' } }, off ? '—' : (S.lookLabel || lx.label(S, S.look)), S.fading ? ' · FADE' : '', S.panic ? ' · PANIC' : ''),
          h('div', { class: 'lk' }, S.looks.filter(l => l.name !== 'off').map(l =>
            h('button', { class: S.look === l.name ? 'cur' : '', onclick: () => lx.fire(S.id, l.name) }, l.label.toUpperCase()))),
          h('div', { class: 'glv', 'data-sid': S.id }),
          h('div', { class: 'ft' },
            h('button', { class: S.onAir ? 'on' : '', onclick: () => lx.onAir(S.id, !S.onAir) }, S.onAir ? 'ON AIR' : 'AIR'),
            h('button', { class: 'lk', onclick: () => lx.fire(S.id, 'off') }, 'OFF'),
            so && !off ? h('button', { onclick: () => lx.act(`/api/spaces/${S.id}/keep-on`) }, 'KEEP ON') : null,
            h('span', { style: { marginLeft: 'auto' }, class: so?.warning ? 'tag warn' : '' },
              !so ? 'NO AUTO-RESET' : off ? `RESET ${so.afterMin}m IDLE` : so.remainingSec != null ? `RESET IN ${Math.ceil(so.remainingSec / 60)}m` : `RESET ${so.afterMin}m IDLE`)));
      }))));
    spaceLevels();
  }, { onLevels: () => spaceLevels() });
  // Group levels on each B Studio card, in the same Eos colours as the sACN view.
  const gLabels = {};
  function spaceLevels() {
    for (const el of document.querySelectorAll('.glv[data-sid]')) {
      const sid = el.dataset.sid, lv = lx.levels?.[sid]?.groups; if (!lv) continue;
      if (!gLabels[sid]) { gLabels[sid] = {}; backend.call('GET', `/api/spaces/${sid}/patch`).then(p => { for (const [g, d] of Object.entries(p?.groups || {})) gLabels[sid][g] = d.label || g; spaceLevels(); }).catch(() => {}); }
      const ks = Object.keys(lv);
      if (el.childElementCount !== ks.length) el.replaceChildren(...ks.map(g => h('span', { 'data-g': g }, h('em', {}, ''), h('b', {}, ''))));
      for (const s of el.children) {
        const g = s.dataset.g, v = Math.round(lv[g] ?? 0);
        s.className = lx.liveClass(`${sid}:${g}`, v);
        s.firstChild.textContent = (gLabels[sid][g] || g).replace(/_/g, ' ');
        s.lastChild.textContent = v ? `${v}` : '0';
      }
    }
  }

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
    // Eos data colours compare each level with the previous cue; here that is the look before it in the space's list.
    const list = (lx.space(ed.space)?.looks || []).filter(l => l.name !== 'off');
    const i = name ? list.findIndex(l => l.name === name) : list.length;
    ed.prevName = i > 0 ? list[i - 1].name : null;
    ed.prev = ed.prevName ? await backend.call('GET', `/api/looks/${ed.space}/${ed.prevName}`) : null;
    if (ed.prev?.error) ed.prev = null;
    if (name) backend.call('GET', `/api/looks/${ed.space}/${name}/history`).then(hs => { ed.hist = hs; schedule(); });
    if (ed.preview) pushPreview();
  }
  function groupAddrs(g) {
    const d = ed.patch?.groups?.[g]; if (!d) return [];
    const u = d.u; const ch = Array.isArray(d.ch) ? d.ch : [];
    return ch.map(a => `${u}/${a}`);
  }
  function groupLevel(g, def = ed.def) {
    if (!def) return 0;
    if (def.groups?.[g] != null) return def.groups[g];
    const a = groupAddrs(g).map(k => def.channels?.[k] ?? 0);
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
    if (r && r.ok !== false) { lx.toast(r.held ? r.message.toUpperCase() : `${name.toUpperCase()} SAVED`, !!r.held); await loadLook(name); }
    schedule();
    return r;
  }
  // ---------- FIRE from Edit ----------
  // FIRE sends the RECORDED look to output with its fade. Unrecorded (red) edits are offered as UPDATE + FIRE.
  // On air, FIRE asks first; firing is the one way an on-air edit reaches output, and it releases a HELD version.
  // Feedback: FIRING button, a fade bar timed to the look's fade, a toast, LIVE in the looks list and on Studio.
  async function fireEdit(S, lk, fadeIn) {
    const name = ed.look; if (!name || ed.firing?.state === 'arm') return;
    const lab = (lk?.label || name).toUpperCase();
    let mode = 'recorded';
    if (ed.dirty) {
      mode = await lx.choose(`${lab} HAS UNRECORDED CHANGES (RED). FIRE SENDS THE RECORDED LOOK.`,
        [['cancel', 'CANCEL'], ['recorded', `FIRE RECORDED v${lk?.version ?? ''}`.trim()], ['update', 'UPDATE + FIRE', 'on']]);
      if (mode === 'cancel') return;
    }
    if (S.onAir && !(await lx.confirm(`${S.name.toUpperCase()} IS ON AIR. FIRE ${lab} TO OUTPUT NOW?`, 'FIRE ON AIR'))) return;
    if (mode === 'update') { const r = await save(name, { fade: Number(fadeIn) || 0 }); if (!r || r.ok === false) return; }
    ed.firing = { look: name, state: 'arm' }; schedule();
    const r = await lx.act(`/api/spaces/${ed.space}/fire`, { look: name, ...(S.onAir ? { override: true } : {}) });
    if (!r || r.ok === false || r.refused) { ed.firing = null; schedule(); return; }
    ed.preview = false; // the controller ends an Edit preview when a look is fired
    const fade = Number(r.fade ?? ed.def.fade ?? 3) || 0;
    ed.firing = { look: name, state: 'fade', t0: performance.now(), fade, version: r.version };
    lx.toast(`${lab} FIRED · v${r.version ?? lk?.version ?? ''} · ${fade}s FADE${r.onAir ? ' · ON AIR' : ''}`);
    schedule(); fireTick();
  }
  const fireP = f => !f ? 0 : f.state === 'done' ? 1 : f.state !== 'fade' ? 0 : f.fade > 0 ? Math.min(1, (performance.now() - f.t0) / (f.fade * 1000)) : 1;
  function fireTick() {
    const f = ed.firing; if (!f || f.state !== 'fade') return;
    const p = fireP(f);
    const bar = document.querySelector('#fbar i'), lab = document.querySelector('#fbar span'), btn = document.querySelector('#firebtn');
    if (bar) bar.style.width = `${(p * 100).toFixed(1)}%`;
    if (lab) lab.textContent = p < 1 ? `FADING ${Math.round(p * 100)}% · ${Math.max(0, f.fade * (1 - p)).toFixed(1)}s` : `LIVE v${f.version ?? ''}`;
    if (btn) btn.textContent = p < 1 ? `FADING ${Math.round(p * 100)}%` : 'FIRE';
    if (p < 1) return requestAnimationFrame(fireTick);
    f.state = 'done'; f.doneAt = performance.now();
    setTimeout(() => { if (ed.firing === f) { ed.firing = null; schedule(); } }, 2500);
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
  // ---------- Edit Levels group layouts: FADERS (default), ROWS, GRID ----------
  // Groups are shown by area: TALENT, SET, FIXTURE TYPES, HOUSE, OTHER. A group's "area" in the station file wins;
  // otherwise it is guessed from its name. Eos groups split across universes ("... (universe 2)") show as one control.
  const LAYOUTS = [['faders', 'FADERS'], ['rows', 'ROWS'], ['grid', 'GRID']];
  lx.editLayout = document.body?.dataset.edit || store.get('lx2.editLayout') || 'faders';
  if (!LAYOUTS.some(([id]) => id === lx.editLayout)) lx.editLayout = 'faders';
  const AREAS = [['house', /practical|work|house/i], ['talent', /(^|_|\s)ad(_|\s|$)|chair|talent|key|fill|back(?!ing)|boost|traffic|lamp/i],
    ['set', /set|led|chroma|cyc|backing|bg|spill|tape|rgb|scenic/i], ['types', /(^|\s)all_|400|quantum|lustr|maverick|astra|48s|fixture/i]];
  const AREA_LABEL = { talent: 'TALENT', set: 'SET', types: 'FIXTURE TYPES', house: 'HOUSE', other: 'OTHER' };
  const AREA_ORDER = ['talent', 'set', 'types', 'house', 'other'];
  function modelsByGroup() {
    if (ed.patch._models) return ed.patch._models;
    const at = {};
    for (const f of ed.patch.fixtures || []) { const t = ed.patch.fixtureTypes?.[f[1]]; if (!t) continue; for (let i = 0; i < (t.footprint || 1); i++) at[`${f[2]}/${f[3] + i}`] = String(t.model || f[1]).replace(/_/g, ' '); }
    const out = {};
    for (const g of Object.keys(ed.patch.groups || {})) out[g] = [...new Set(groupAddrs(g).map(k => at[k]).filter(Boolean))];
    return (ed.patch._models = out);
  }
  function entries(groups) {
    const M = modelsByGroup(), map = new Map();
    for (const g of groups) {
      const d = ed.patch.groups[g], label = d.label || g, norm = label.replace(/\s*\(universe \d+\)\s*$/i, '');
      const key = norm !== label ? `u:${norm}` : g;
      let e = map.get(key);
      if (!e) { e = { key, label: norm, ids: [], us: new Set(), n: 0, models: new Set() }; map.set(key, e); }
      e.ids.push(g); if (d.u != null) e.us.add(d.u); e.n += groupAddrs(g).length; (M[g] || []).forEach(m => e.models.add(m));
    }
    for (const e of map.values()) {
      const d = ed.patch.groups[e.ids[0]];
      e.area = d.area || (AREAS.find(([, re]) => re.test(`${e.ids[0]} ${e.label}`)) || ['other'])[0];
      e.meta = [[...e.us].map(u => `U${u}`).join('+'), `${e.n} CH`, [...e.models].slice(0, 2).join(', ') + (e.models.size > 2 ? ` +${e.models.size - 2}` : '')].filter(Boolean).join(' · ');
    }
    const list = [...map.values()].sort((a, b) => AREA_ORDER.indexOf(a.area) - AREA_ORDER.indexOf(b.area));
    list.forEach((e, i) => (e.num = i + 1));
    return list;
  }
  const byArea = list => AREA_ORDER.map(a => [a, list.filter(e => e.area === a)]).filter(([, l]) => l.length);
  const eLevel = (e, def = ed.def) => Math.round(e.ids.reduce((s, g) => s + groupLevel(g, def), 0) / e.ids.length);
  // ETC Eos data colours: red manual (changed, not recorded), blue up from the previous cue, green down,
  // magenta tracked (unchanged), grey default (nothing there).
  lx.eosClass = (cur, stored, prev) => cur !== stored ? 'd-man' : !cur && !prev ? 'd-def' : cur > prev ? 'd-up' : cur < prev ? 'd-down' : 'd-trk';
  const eCls = e => lx.eosClass(eLevel(e), eLevel(e, ed.base), eLevel(e, ed.prev));
  const EOS = ['d-man', 'd-up', 'd-down', 'd-trk', 'd-def'];
  const repaint = (e, ...els) => { const c = eCls(e); for (const el of els) { el.classList.remove(...EOS); el.classList.add(c); } markModified(); };
  const markModified = () => { const t = $('#edmod'); if (t) t.hidden = !ed.dirty; };
  const eSet = (e, v) => { for (const g of e.ids) setGroup(g, v); };
  const eSel = e => e.ids.includes(ed.group);
  const pick = e => { ed.group = eSel(e) ? null : e.ids[0]; schedule(); };
  const clamp100 = v => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  // While a fader or level bar is held, the page is not redrawn under the finger.
  document.addEventListener('pointerup', () => { if (ed.drag) { ed.drag = false; schedule(); } });
  document.addEventListener('pointercancel', () => { if (ed.drag) { ed.drag = false; schedule(); } });
  const held = { onpointerdown: () => { ed.drag = true; } };

  const layouts = {
    // A: compact console faders in banks by area, like a desk's fader wing.
    faders: list => h('div', { class: 'efd' }, byArea(list).map(([a, l]) => h('div', { class: 'bank' },
      h('div', { class: 'hd' }, AREA_LABEL[a], h('span', { class: 'r' }, `${l.length}`)),
      h('div', { class: 'strip' }, l.map(e => {
        const v = eLevel(e);
        const num = h('input', { class: `val ${eCls(e)}`, type: 'number', min: 0, max: 100, value: v, onchange: ev => { eSet(e, clamp100(ev.target.value)); schedule(); } });
        return h('div', { class: 'fd' + (eSel(e) ? ' sel' : '') },
          num,
          h('div', { class: 'thr' }, h('i', { class: 'sc' }),
            h('input', { class: `v ${eCls(e)}`, type: 'range', min: 0, max: 100, value: v, 'aria-label': e.label, ...held,
              oninput: ev => { eSet(e, ev.target.value); num.value = ev.target.value; repaint(e, num, ev.target); },
              onwheel: ev => { ev.preventDefault(); const nv = clamp100(eLevel(e) + (ev.deltaY < 0 ? 1 : -1) * (ev.shiftKey ? 5 : 1)); eSet(e, nv); num.value = nv; ev.target.value = nv; repaint(e, num, ev.target); } })),
          h('button', { class: 'nm', title: `${e.label}\n${e.meta}`, onclick: () => pick(e) }, e.label));
      }))))),
    // B: numbered rows with a level bar, nudge keys and an Eos-style command line ("3 @ 50", "1 thru 4 @ full", "keys @ +10").
    rows: list => {
      const cl = h('input', { class: 'cl', placeholder: '3 @ 50 · 1 thru 4 @ FULL · KEYS @ +10', onkeydown: ev => { if (ev.key === 'Enter') { command(cl.value, list) && (cl.value = ''); } } });
      return h('div', { class: 'erw' },
        h('div', { class: 'cmd' }, h('span', { class: 'mut' }, 'CMD'), cl, h('button', { onclick: () => command(cl.value, list) && (cl.value = '') }, 'ENTER')),
        byArea(list).map(([a, l]) => h('div', { class: 'blk' }, h('div', { class: 'hd' }, AREA_LABEL[a]),
          l.map(e => {
            const v = eLevel(e);
            const fill = h('i', { class: eCls(e), style: { width: `${v}%` } }), val = h('input', { class: eCls(e), type: 'number', min: 0, max: 100, value: v, onchange: ev => { eSet(e, clamp100(ev.target.value)); schedule(); } });
            const setX = ev => { const r = ev.currentTarget.getBoundingClientRect(); const nv = clamp100((ev.clientX - r.left) / (r.width || 1) * 100); fill.style.width = `${nv}%`; val.value = nv; eSet(e, nv); repaint(e, fill, val); };
            const nudge = d => { eSet(e, clamp100(eLevel(e) + d)); schedule(); };
            return h('div', { class: 'rw' + (eSel(e) ? ' sel' : '') },
              h('span', { class: 'no' }, String(e.num)),
              h('button', { class: 'nm', title: e.ids.join(', '), onclick: () => pick(e) }, e.label),
              h('div', { class: 'lvl', onpointerdown: ev => { ed.drag = true; ev.currentTarget.setPointerCapture?.(ev.pointerId); setX(ev); }, onpointermove: ev => { if (ed.drag && ev.buttons) setX(ev); },
                onwheel: ev => { ev.preventDefault(); nudge((ev.deltaY < 0 ? 1 : -1) * (ev.shiftKey ? 5 : 1)); } }, fill),
              val,
              h('div', { class: 'nd' }, h('button', { onclick: () => nudge(-5) }, '−5'), h('button', { onclick: () => nudge(5) }, '+5'),
                h('button', { onclick: () => { eSet(e, 100); schedule(); } }, 'FL'), h('button', { onclick: () => { eSet(e, 0); schedule(); } }, '0')),
              h('span', { class: 'mt' }, e.meta));
          }))));
    },
    // C: numbered tiles by area and fixture type, an Eos-style keypad (the computer keyboard drives it too) and a level wheel.
    grid: list => {
      ed.glist = list;
      ed.gsel = new Set([...(ed.gsel || [])].filter(k => list.some(e => e.key === k)));
      const sel = list.filter(e => ed.gsel.has(e.key));
      const step = ed.fine ? 1 : 5;
      const avg = () => sel.length ? Math.round(sel.reduce((s, e) => s + eLevel(e), 0) / sel.length) : 0;
      const tiles = new Map();
      const kb = t => h('button', { 'data-k': t, class: (t === 'ENTER' ? 'on ' : '') + (/%/.test(t) ? 'w2 ' : '') + (ed.kpHit?.t === t && Date.now() - ed.kpHit.at < 180 ? 'hit' : ''), title: KEYNAME[t] ? `Keyboard: ${KEYNAME[t]}` : '', onclick: () => kpKey(t) },
        t === '-' ? '−' : t === '-%' ? '−%' : t === 'CLR' ? 'CLEAR' : t, KEYCAP[t] ? h('small', {}, KEYCAP[t]) : null);
      const avgEl = h('span', { class: 'r' }, sel.length ? `${avg()}%` : '');
      const knob = h('div', { class: 'knob', style: { transform: `rotate(${ed.wrot || 0}deg)` } });
      const wv = h('span', { class: 'wv' }, sel.length ? `${avg()}%` : 'SELECT', h('small', {}, ed.wsum ? `${ed.wsum > 0 ? '+' : ''}${ed.wsum}` : `${step}% / CLICK`));
      // One wheel click moves every selected group by the step; the knob turns and the readouts follow as it moves.
      const turn = (wel, n) => {
        if (!sel.length || !n) return;
        const d = n * step;
        for (const e of sel) { eSet(e, clamp100(eLevel(e) + d)); const t = tiles.get(e.key); if (t) { const v = eLevel(e); t.b.textContent = v; t.i.style.height = `${v}%`; repaint(e, t.b, t.i); } }
        ed.wrot = ((ed.wrot || 0) + n * 15) % 360; ed.wsum = (ed.wsum || 0) + d;
        knob.style.transform = `rotate(${ed.wrot}deg)`;
        wv.firstChild.textContent = `${avg()}%`; wv.lastChild.textContent = `${ed.wsum > 0 ? '+' : ''}${ed.wsum}`; avgEl.textContent = `${avg()}%`;
        wel.classList.add('turn');
        clearTimeout(ed.wt); ed.wt = setTimeout(() => { ed.wsum = 0; wel.classList.remove('turn'); if (!ed.drag) schedule(); }, 700);
      };
      lx.gridTurn = n => { const w = $('.egr .whl'); if (w) turn(w, n); };
      let wx = null;
      return h('div', { class: 'egr' },
        h('div', { class: 'areas' }, byArea(list).map(([a, l]) => h('div', { class: 'col2' }, h('div', { class: 'hd' }, AREA_LABEL[a], h('span', { class: 'r' }, `${l.length}`)),
          h('div', { class: 'tl' }, l.map(e => {
            const v = eLevel(e);
            const b = h('b', { class: eCls(e) }, `${v}`), fill = h('i', { class: eCls(e), style: { height: `${v}%` } });
            tiles.set(e.key, { b, i: fill });
            return h('button', { class: 'gt' + (ed.gsel.has(e.key) ? ' sel' : ''), title: e.meta,
              onclick: () => { ed.gsel.has(e.key) ? ed.gsel.delete(e.key) : ed.gsel.add(e.key); ed.group = ed.gsel.has(e.key) ? e.ids[0] : (sel.find(x => x !== e)?.ids[0] || null); schedule(); },
              onwheel: ev => { ev.preventDefault(); eSet(e, clamp100(v + (ev.deltaY < 0 ? 1 : -1) * step)); schedule(); } },
              h('span', { class: 'gl' }, h('em', {}, `${e.num}`), e.label), b, h('small', {}, [...e.models][0] || `${e.n} CH`), fill);
          }))))),
        h('div', { class: 'kp panel' },
          h('div', { class: 'hd' }, `${sel.length} SELECTED`, avgEl),
          h('div', { class: 'ent' + (kbFocus() ? '' : ' nofocus'), title: 'ETC Eos keyboard shortcuts work here: digits, A @, T Thru, F Full, O Out, = +, - −, Shift= +%, Shift- −%, Enter, Backspace Clear, Shift+Backspace clear line, Page Up Last, Page Down Next, Ctrl+L Select Last.' },
            (ed.kp || []).length ? ed.kp.map(t => t === '-' ? '−' : t === '-%' ? '−%' : t).join(' ') : sel.length ? '@ _' : '_',
            kbFocus() ? null : h('small', {}, 'CLICK HERE FOR KEYBOARD')),
          h('div', { class: 'pad4 kpad' }, ['7', '8', '9', 'THRU', '4', '5', '6', '@', '1', '2', '3', 'FULL', 'CLR', '0', '+', 'OUT', 'LAST', 'NEXT', '-', 'ENTER', '+%', '-%'].map(kb)),
          h('div', { class: 'seg fc' }, h('button', { class: ed.fine ? 'sel' : '', onclick: () => { ed.fine = true; store.set('lx2.wheelFine', 1); schedule(); } }, 'FINE 1%'),
            h('button', { class: ed.fine ? '' : 'sel', onclick: () => { ed.fine = false; store.set('lx2.wheelFine', 0); schedule(); } }, 'COARSE 5%')),
          h('div', { class: 'whl' + (sel.length ? '' : ' off'), title: 'Drag up/down or left/right, or scroll, to trim the selection. Arrow keys work too.',
            onpointerdown: ev => { if (!sel.length) return; ed.drag = true; wx = ev.clientX - ev.clientY; ev.currentTarget.setPointerCapture?.(ev.pointerId); },
            onpointermove: ev => { if (wx == null || !ev.buttons) return; const p = ev.clientX - ev.clientY, n = Math.trunc((p - wx) / 8); if (n) { wx += n * 8; turn(ev.currentTarget, n); } },
            onpointerup: () => { wx = null; },
            onwheel: ev => { ev.preventDefault(); turn(ev.currentTarget, ev.deltaY < 0 ? 1 : -1); } }, knob, wv),
          h('div', { class: 'row' }, h('button', { disabled: !sel.length, onclick: () => { ed.gsel.clear(); ed.group = null; schedule(); } }, 'CLEAR SELECTION'),
            h('button', { onclick: () => { for (const e of list) ed.gsel.add(e.key); schedule(); } }, 'ALL'))));
    },
  };
  // Grid keypad, Eos-style: [targets] @ [level] ENTER. Targets are tile numbers, "a THRU b", joined with + and taken out
  // with −; with no targets the selection is used. FULL and OUT finish the command at once, as on Eos.
  // Targets with no @ just select, as Eos selects channels. After @, "+ n" and "− n" trim up or down.
  ed.fine = store.get('lx2.wheelFine') === '1';
  // Keys as ETC's Eos Family hotkeys page lists them, shown on the keypad.
  const KEYCAP = { '@': 'A', THRU: 'T', FULL: 'F', OUT: 'O', '+': '=', '-': '-', '+%': '⇧=', '-%': '⇧-', CLR: '⌫', ENTER: '↵', LAST: 'PGUP', NEXT: 'PGDN' };
  const KEYNAME = { '@': 'A (or @ or *)', THRU: 'T', FULL: 'F', OUT: 'O', '+': '= (or +)', '-': '-', '+%': 'Shift =', '-%': 'Shift -', CLR: 'Backspace (Shift+Backspace clears the line)', ENTER: 'Enter', LAST: 'Page Up', NEXT: 'Page Down' };
  const PCT = 10; // what +% and −% move by
  const kbFocus = () => { try { return document.hasFocus(); } catch { return true; } };
  window.addEventListener('focus', () => { if (lx.page === 'edit') schedule(); });
  window.addEventListener('blur', () => { if (lx.page === 'edit') schedule(); });
  const selNums = () => (ed.glist || []).filter(e => ed.gsel?.has(e.key)).map(e => e.num);
  const selectNums = nums => { const list = ed.glist || []; const pick = list.filter(e => nums.includes(e.num)); if (!pick.length) return; ed.lastSel = [...(ed.gsel || [])]; ed.gsel = new Set(pick.map(e => e.key)); ed.group = pick[0].ids[0]; };
  function kpKey(t) {
    const k = ed.kp ||= [];
    ed.kpHit = { t, at: Date.now() }; setTimeout(schedule, 200);
    const last = k[k.length - 1];
    const n = (ed.glist || []).length;
    if (t === 'NEXT' || t === 'LAST') {
      // Eos Next / Last: step the selection to the following or previous number.
      const cur = selNums(), from = cur.length ? (t === 'NEXT' ? Math.max(...cur) : Math.min(...cur)) : 0;
      if (n) selectNums([(((from - 1 + (t === 'NEXT' ? 1 : -1)) % n) + n) % n + 1]);
      k.length = 0; schedule(); return;
    }
    if (t === 'SELLAST') { if (ed.lastSel) { const was = [...(ed.gsel || [])]; ed.gsel = new Set(ed.lastSel); ed.lastSel = was; } schedule(); return; }
    if (t === '+%' || t === '-%') { const i = k.indexOf('@'); if (i >= 0) k.length = i; k.push('@', t === '+%' ? '+' : '-', String(PCT)); runKp(); schedule(); return; }
    if (/^\d$/.test(t)) { if (/^\d+$/.test(last || '')) k[k.length - 1] = String(Number(last + t)).slice(0, 3); else k.push(t); }
    else if (t === 'CLR') k.pop();
    else if (t === 'CLRALL') k.length = 0;
    else if (t === 'ENTER') runKp();
    else if (t === 'FULL' || t === 'OUT') { const i = k.indexOf('@'); if (i < 0) k.push('@'); else k.length = i + 1; k.push(t); runKp(); }
    else if (t !== last || /^\d/.test(t)) k.push(t);
    schedule();
  }
  function runKp() {
    const k = ed.kp || [], list = ed.glist || []; ed.kp = [];
    if (!k.length) return;
    const at = k.indexOf('@'), left = at < 0 ? k : k.slice(0, at), right = at < 0 ? [] : k.slice(at + 1);
    let targets = new Set(list.filter(e => ed.gsel?.has(e.key)));
    if (left.length) {
      targets = new Set(); let op = '+';
      for (let i = 0; i < left.length; i++) {
        const t = left[i];
        if (t === '+' || t === '-') { op = t; continue; }
        if (!/^\d+$/.test(t)) continue;
        let lo = +t, hi = +t;
        if (left[i + 1] === 'THRU' && /^\d+$/.test(left[i + 2] || '')) { hi = +left[i + 2]; i += 2; }
        for (const e of list) if (e.num >= Math.min(lo, hi) && e.num <= Math.max(lo, hi)) op === '+' ? targets.add(e) : targets.delete(e);
      }
    }
    if (!targets.size) { lx.toast('NOTHING SELECTED', true); return; }
    const keys = [...targets].map(e => e.key);
    if (keys.join() !== [...(ed.gsel || [])].join()) ed.lastSel = [...(ed.gsel || [])];
    ed.gsel = new Set(keys); ed.group = [...targets][0].ids[0];
    if (at < 0) return;
    const r = right.join(' ');
    const m = r.match(/^(FULL|OUT|[+-]?\s*\d+)$/);
    if (!m) { lx.toast('LEVEL? TYPE @ 50, @ FULL OR @ + 10', true); return; }
    for (const e of targets) eSet(e, r === 'FULL' ? 100 : r === 'OUT' ? 0 : /^[+-]/.test(r) ? clamp100(eLevel(e) + Number(r.replace(/\s/g, ''))) : clamp100(r));
    lx.toast(`${targets.size} GROUP${targets.size > 1 ? 'S' : ''} @ ${r}`);
  }
  // The computer keyboard drives the grid keypad with the ETC Eos Family hotkeys (ETC's Hotkeys page):
  // digits, A/@/* At, T Thru, F Full, O Out, = or + plus, - minus, Shift = +%, Shift - −%, Enter, Backspace Clear,
  // Shift+Backspace or Ctrl+Alt+Backspace Clear Command Line, Page Up Last, Page Down Next, Ctrl+L Select Last.
  // Esc also clears the line, and the arrow keys turn the level wheel.
  lx.gridKey = ev => {
    const k = ev.key, ca = ev.ctrlKey && ev.altKey, plain = !ev.ctrlKey && !ev.metaKey && !ev.altKey;
    if (k === 'Backspace') return ev.shiftKey || ca ? 'CLRALL' : plain ? 'CLR' : null;
    if (ca && (k === '=' || k === '+')) return '+%';
    if (ca && (k === '-' || k === '_')) return '-%';
    if (ev.ctrlKey && !ev.altKey && (k === 'l' || k === 'L')) return 'SELLAST';
    if (!plain) return null;
    if (/^[0-9]$/.test(k)) return k;
    if (k === 'a' || k === 'A' || k === '@' || k === '*') return '@';
    if (k === 't' || k === 'T') return 'THRU';
    if (k === 'f' || k === 'F') return 'FULL';
    if (k === 'o' || k === 'O') return 'OUT';
    if (k === '=') return '+';
    if (k === '+') return ev.shiftKey && ev.code === 'Equal' ? '+%' : '+';
    if (k === '-') return '-';
    if (k === '_') return '-%';
    if (k === 'Enter') return 'ENTER';
    if (k === 'Escape') return 'CLRALL';
    if (k === 'PageUp') return 'LAST';
    if (k === 'PageDown') return 'NEXT';
    return null;
  };
  window.addEventListener('keydown', ev => {
    if (lx.page !== 'edit' || lx.editLayout !== 'grid' || !ed.glist) return;
    if (ev.target?.closest?.('input,select,textarea,[contenteditable]')) return;
    const t = lx.gridKey(ev);
    if (t) { ev.preventDefault(); ev.stopPropagation(); kpKey(t); return; }
    const n = !ev.ctrlKey && !ev.metaKey && !ev.altKey && (ev.key === 'ArrowUp' || ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowDown' || ev.key === 'ArrowLeft' ? -1 : 0);
    if (n) { ev.preventDefault(); lx.gridTurn?.(n); }
  }, true);
  // Command line for layout B. Targets: row numbers, "a thru b", or words from a group name; "+" joins targets.
  function command(text, list) {
    const m = String(text).trim().match(/^(.+?)\s*(?:@|at)\s*(full|fl|out|[+-]?\d+)$/i);
    if (!m) { lx.toast('TYPE: TARGET @ LEVEL', true); return false; }
    const hit = new Set();
    for (const part of m[1].split(/\s*\+\s*/)) {
      const r = part.match(/^(\d+)\s*(?:thru|through|-)\s*(\d+)$/i);
      if (r) { for (let i = Math.min(+r[1], +r[2]); i <= Math.max(+r[1], +r[2]); i++) list.filter(e => e.num === i).forEach(e => hit.add(e)); }
      else if (/^\d+$/.test(part)) list.filter(e => e.num === +part).forEach(e => hit.add(e));
      else list.filter(e => e.label.toLowerCase().includes(part.toLowerCase())).forEach(e => hit.add(e));
    }
    if (!hit.size) { lx.toast('NO MATCHING GROUP', true); return false; }
    const w = m[2].toLowerCase();
    for (const e of hit) eSet(e, w === 'full' || w === 'fl' ? 100 : w === 'out' ? 0 : /^[+-]/.test(w) ? clamp100(eLevel(e) + Number(w)) : clamp100(w));
    lx.toast(`${hit.size} GROUP${hit.size > 1 ? 'S' : ''} @ ${w.toUpperCase()}`);
    schedule(); return true;
  }
  function groupArea(groups) {
    if (!groups.length) return h('div', { class: 'dim' }, 'NO GROUPS');
    const list = entries(groups);
    return h('div', { class: 'gctl' }, (layouts[lx.editLayout] || layouts.faders)(list));
  }
  function layoutSwitch() {
    return h('div', { class: 'seg' }, h('span', { class: 'mut' }, 'LAYOUT'), LAYOUTS.map(([id, l]) =>
      h('button', { class: lx.editLayout === id ? 'sel' : '', onclick: () => { lx.editLayout = id; store.set('lx2.editLayout', id); schedule(); } }, l)));
  }
  function paramBlock(fx) {
    return ed.group ? h('div', { class: 'fx', style: { marginTop: '12px' } },
          h('div', { class: 'hd' }, `PARAMETERS · ${(ed.patch.groups[ed.group].label || ed.group).toUpperCase()}`, h('span', { class: 'r' }, fx.length ? 'DMX 0-255' : 'INTENSITY ONLY')),
          fx.map(f => {
            const t = ed.patch.fixtureTypes[f[1]];
            return h('div', { class: 'f' }, h('div', {}, `${f[0]} ${f[4] || ''}`, h('span', { class: 'mut' }, `  ${t.model} · ${f[2]}/${f[3]}`)),
              t.params.map(([pn, off, size]) => {
                const k = `${f[2]}/${f[3] + off - 1}`;
                const cur = lx.dmx(ed.def.channels[k] ?? 0);
                const pc = lx.eosClass(cur, lx.dmx(ed.base.channels?.[k] ?? 0), lx.dmx(ed.prev?.channels?.[k] ?? 0));
                return h('div', { class: 'p' }, h('span', {}, pn + (size > 1 ? ' (16b)' : '')),
                  h('input', { type: 'number', class: pc, min: 0, max: 255, value: cur, onchange: e => { const d = Math.max(0, Math.min(255, Number(e.target.value) || 0)); ed.def.channels[k] = Math.round(d / 2.55 * 100) / 100; ed.dirty = true; pushPreview(); schedule(); } }),
                  h('span', { class: 'mut' }, k));
              }));
          })) : h('div', { class: 'mut', style: { marginTop: '10px', fontSize: '11px' } }, 'SELECT A GROUP FOR FIXTURE PARAMETERS');
  }
  // ---------- palettes in Edit: apply an intensity, colour or preset palette to the selected groups ----------
  // The look stores a reference ({group: {cp: "15"}}), so changing the palette later changes every look using it.
  const PK = [['ip', 'IP', 'INTENSITY'], ['cp', 'CP', 'COLOUR'], ['pr', 'PR', 'PRESET']];
  ed.palKind = 'cp';
  async function loadPalettes(id) { const r = await backend.call('GET', `/api/setup/${id}/rig`).catch(() => null); if (id === ed.palsFor) { ed.pals = r && r.palettes ? r.palettes : {}; ed.palRig = r && r.fixtures ? r : null; schedule(); } }
  // Does a palette hold values for any of these fixtures? (Eos palettes are often recorded for a few fixtures only.)
  const palFits = (p, fx) => !fx || p.level != null || Object.keys(p.all || {}).length > 0 || fx.some(f => p.byType?.[f[1]] || p.byFixture?.[f[0]]);
  (lx.onRig ||= []).push(m => { if (!ed.space || (m.space && m.space !== ed.space)) return; ed.palsFor = null; loadPatch(ed.space).then(schedule); });
  function selectedGroups(groups) {
    if (ed.gsel?.size && ed.glist) return ed.glist.filter(e => ed.gsel.has(e.key)).flatMap(e => e.ids);
    if (!ed.group) return [];
    const e = entries(groups).find(x => x.ids.includes(ed.group));
    return e ? e.ids : [ed.group];
  }
  function paletteStrip(groups) {
    if (ed.palsFor !== ed.space) { ed.palsFor = ed.space; ed.pals = null; loadPalettes(ed.space); }
    if (!ed.pals) return null;
    const kinds = PK.filter(([k]) => Object.keys(ed.pals[k] || {}).length);
    if (!kinds.length) return null;
    if (!kinds.some(([k]) => k === ed.palKind)) ed.palKind = kinds[0][0];
    const sel = selectedGroups(groups);
    const refs = ed.def.palettes || {};
    const cur = sel.map(g => refs[g]?.[ed.palKind]).filter(x => x != null);
    const apply = id => {
      if (!sel.length) return lx.toast('SELECT A GROUP FIRST', true);
      ed.def.palettes = { ...(ed.def.palettes || {}) };
      for (const g of sel) {
        const r = { ...(ed.def.palettes[g] || {}) };
        if (id == null) delete r[ed.palKind]; else r[ed.palKind] = id;
        if (Object.keys(r).length) ed.def.palettes[g] = r; else delete ed.def.palettes[g];
      }
      ed.dirty = true; pushPreview(); schedule(); markModified();
    };
    const list = Object.entries(ed.pals[ed.palKind] || {}).sort((a, b) => Number(a[0]) - Number(b[0]));
    const chs = new Set(sel.flatMap(g => ed.palRig?.groups?.[g]?.fixtures || []));
    const fx = sel.length && ed.palRig ? ed.palRig.fixtures.filter(f => chs.has(f[0])) : null;
    const used = Object.entries(refs).filter(([, r]) => r && Object.keys(r).length);
    return h('div', { class: 'palstrip' },
      h('div', { class: 'hd' }, 'PALETTES', h('span', { class: 'r' }, sel.length ? `→ ${sel.map(g => (ed.patch?.groups?.[g]?.label || g)).join(', ').toUpperCase()}` : 'SELECT A GROUP')),
      h('div', { class: 'row' }, h('div', { class: 'seg' }, kinds.map(([k, s]) => h('button', { class: ed.palKind === k ? 'sel' : '', onclick: () => { ed.palKind = k; schedule(); } }, s))),
        h('button', { disabled: !cur.length, onclick: () => apply(null) }, `CLEAR ${PK.find(x => x[0] === ed.palKind)[1]}`)),
      h('div', { class: 'pals' }, list.map(([id, p]) => h('button', { class: (cur.includes(id) ? 'sel' : '') + (palFits(p, fx) ? '' : ' na'), title: palFits(p, fx) ? p.label : `${p.label || ''}: no values recorded for these fixtures`, onclick: () => apply(id) },
        h('b', {}, `${PK.find(x => x[0] === ed.palKind)[1]} ${id}`), h('span', {}, p.label || '')))),
      used.length ? h('div', { class: 'mut', style: { fontSize: '11px', marginTop: '6px' } }, 'IN THIS LOOK: ', used.map(([g, r]) => `${(ed.patch?.groups?.[g]?.label || g).toUpperCase()} ${Object.entries(r).map(([k, v]) => `${k.toUpperCase()} ${v}`).join(' ')}`).join(' · ')) : null);
  }
  lx.addPage('edit', 'EDIT', (root) => {
    if (!ed.space) { ed.space = lx.studio.id; loadPatch(ed.space).then(() => loadLook(lx.studio.look && lx.studio.look !== 'off' ? lx.studio.look : null)).then(schedule); }
    const S = lx.space(ed.space);
    if (!ed.def) { root.replaceChildren(h('div', { class: 'pad dim' }, 'LOADING…')); return; }
    if (ed.drag) return;
    const looks = S.looks;
    const groups = Object.keys(ed.patch?.groups || {});
    if (ed.group && !groups.includes(ed.group)) ed.group = null;
    const fx = ed.group ? fixturesIn(ed.group) : [];
    const lk = looks.find(l => l.name === ed.look);
    // On-air edit lock: the controller ends a preview when the space goes on air and refuses a new one.
    if (S.onAir && ed.preview) ed.preview = false;
    const held = (S.held || []).find(x => x.look === ed.look);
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
            h('span', {}, l.label,
              S.look === l.name || S.stack?.includes(l.name) ? h('span', { class: 'tag live', style: { marginLeft: '6px' } }, S.fading && S.look === l.name ? 'FADING' : 'LIVE') : null),
            h('span', { class: 'mut' }, [(S.held || []).some(x => x.look === l.name) ? 'HELD ' : '', l.layer ? l.layer.slice(0, 3).toUpperCase() + ' ' : '', l.recorded ? `REC v${l.version}` : `v${l.version}`].join('')))))),
      h('div', { class: 'col' },
        h('div', { class: 'hd' }, ed.look ? `${(lk?.label || ed.look).toUpperCase()}` : 'NEW LOOK', h('span', { id: 'edmod', class: 'tag man', hidden: !ed.dirty, title: 'Manual data: changed here, not recorded yet' }, 'MANUAL'),
          ed.preview ? h('span', { class: 'tag prev', title: 'Your unrecorded levels are on output now' }, 'PREVIEW ON OUTPUT')
            : h('span', { class: 'tag', title: 'Edits stay off output until PREVIEW, UPDATE on a live look (off air), or FIRE' }, 'BLIND'),
          ed.look && (S.look === ed.look || S.stack?.includes(ed.look)) ? h('span', { class: 'tag live', title: 'This look is on output' }, S.fading && S.look === ed.look ? 'FADING' : `LIVE v${lk?.version ?? ''}`) : null,
          held ? h('span', { class: 'tag warn', title: `Output still has v${held.onOutput}; v${held.saved} goes out when the look is fired` }, `HELD v${held.onOutput} ON OUTPUT`) : null,
          h('span', { class: 'r' }, `${Object.keys(ed.def.channels).length} ADDR · ${groups.length} GROUPS`)),
        h('div', { class: 'row', style: { marginBottom: '10px' } },
          h('button', { class: ed.preview ? 'on' : '', disabled: S.onAir && !ed.preview, title: S.onAir ? 'On air: Edit changes stay off output until you fire the look' : '', onclick: () => setPreview(!ed.preview) }, S.onAir ? 'PREVIEW LOCKED' : ed.preview ? 'PREVIEW OFF' : 'PREVIEW'),
          h('button', { disabled: !ed.dirty, onclick: () => { ed.def = JSON.parse(JSON.stringify(ed.base)); ed.def.channels ||= {}; ed.def.groups ||= {}; ed.dirty = false; pushPreview(); schedule(); } }, 'REVERT'),
          ed.look ? h('button', { id: 'firebtn', class: `fire${ed.firing ? ' ' + ed.firing.state : ''}${S.onAir ? ' air' : ''}`, title: S.onAir ? 'On air: asks first, then sends the recorded look to output' : 'Send the recorded look to output with its fade',
            disabled: ed.firing?.state === 'arm', onclick: () => fireEdit(S, lk, fd.value) }, ed.firing?.state === 'arm' ? 'FIRING…' : ed.firing?.state === 'fade' ? 'FADING' : S.onAir ? 'FIRE ON AIR' : 'FIRE') : null,
          S.onAir ? h('span', { class: 'tag air', title: 'Saves are kept, but output keeps the fired version until the look is fired again' }, 'ON AIR · EDIT LOCKED') : null,
          layoutSwitch()),
        ed.look && ed.firing && ed.firing.look === ed.look ? h('div', { id: 'fbar', class: `fbar ${ed.firing.state}` }, h('i', { style: { width: `${(fireP(ed.firing) * 100).toFixed(1)}%` } }),
          h('span', {}, ed.firing.state === 'arm' ? 'FIRING…' : ed.firing.state === 'done' ? `LIVE v${ed.firing.version ?? ''}` : 'FADING')) : null,
        h('div', { class: 'ehint' }, h('b', {}, 'PREVIEW'), ' unrecorded edits on output, off air only · ', h('b', {}, 'UPDATE / RECORD'), ' save the look · ', h('b', {}, 'FIRE'), ' send the recorded look to output'),
        groupArea(groups), paletteStrip(groups), paramBlock(fx)),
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
          h('div', { class: 'hd' }, ed.look.toUpperCase(), h('span', { class: 'r', title: 'Playback priority and intensity merge: change them on PLAYBACK' }, `P${lk?.priority ?? 5} ${(lk?.intensity || 'ltp').toUpperCase()}`)),
          h('button', { disabled: !ed.dirty, onclick: () => save(ed.look, { fade: Number(fd.value) || 0 }) }, 'UPDATE'),
          lk?.recorded ? h('button', { class: 'danger', onclick: () => del(ed.look) }, 'DELETE') : h('div', { class: 'mut', style: { fontSize: '11px' } }, 'STATION FILE LOOK. UPDATE ONLY.')) : null,
        ed.look ? h('div', { class: 'panel', style: { marginTop: '10px' } },
          h('div', { class: 'hd' }, 'HISTORY'),
          !ed.hist ? h('div', { class: 'mut' }, '…') : h('table', { class: 't' }, h('tbody', {}, (ed.hist.versions || []).slice().reverse().map(x => ({ ...x, version: x.version ?? x.v })).map(v =>
            h('tr', {}, h('td', {}, `v${v.version}`), h('td', { class: 'dim', title: v.at || '' }, (v.by || '') + (v.note ? ` · ${v.note}` : '')),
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
    for (let i = 0; i < 512; i++) { const v = d.a[i]; const c = cells[i]; c.lastChild.textContent = v ? v : ''; c.className = lx.liveClass(`${sa.u}/${i + 1}`, v); c.style.setProperty('--a', v ? (0.12 + v / 255 * 0.5).toFixed(2) : 0); }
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
        h('div', { class: 'hd' }, 'STATION', backend.demo ? null : h('span', { class: 'r' }, h('button', { onclick: () => lx.changePin() }, 'CHANGE PIN'))),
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

  // ---------- UNLOCK (shared programmer PIN, /setup only) ----------
  // Running the show needs no sign-in. Setup unlocks with one PIN the programmers share, typed here on the
  // keypad (or a keyboard). The first time, there is no PIN yet: this page asks for one to be set.
  let who = null;
  lx.addPage('unlock', 'SETUP', (root) => {
    if (!who) { who = {}; backend.call('GET', '/api/setup/whoami').then(r => { who = r || { pinSet: true }; root.dataset.v = ''; schedule(); }).catch(() => { who = { pinSet: true }; schedule(); }); }
    if (root.dataset.v === 'u' || who.pinSet == null && !who.ok) return;
    root.dataset.v = 'u';
    const first = who.pinSet === false;
    const k = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'off', placeholder: first ? 'new PIN' : 'PIN', style: { width: '100%', fontSize: '20px', textAlign: 'center', letterSpacing: '.3em' } });
    const k2 = first ? h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'off', placeholder: 'same PIN again', style: { width: '100%', fontSize: '20px', textAlign: 'center', letterSpacing: '.3em' } }) : null;
    let focus = k;
    k.onfocus = () => (focus = k); if (k2) k2.onfocus = () => (focus = k2);
    const msg = h('div', { class: 'mut', style: { fontSize: '11px', minHeight: '14px' } }, '');
    const done = r => { lx.prog.key = r.session; lx.prog.ok = true; session.set('lx2.prog', r.session); who = null; built = false; go(document.body?.dataset.start || 'patch'); };
    const submit = async () => {
      msg.textContent = '';
      if (first) {
        if (k.value !== k2.value) { msg.textContent = 'THE TWO PINS DIFFER'; return; }
        const r = await backend.call('POST', '/api/setup/pin', { pin: k.value }).catch(() => null);
        if (r?.ok && r.session) return done(r);
        msg.textContent = (r?.message || 'COULD NOT SET THE PIN').toUpperCase();
      } else {
        const r = await backend.call('POST', '/api/setup/unlock', { pin: k.value }).catch(() => null);
        if (r?.ok && r.session) return done(r);
        if (r?.pinSet === false) { who = null; root.dataset.v = ''; return schedule(); }
        msg.textContent = (r?.message || 'NO ANSWER FROM THE CONTROLLER').toUpperCase(); k.value = ''; focus = k;
      }
    };
    for (const i of [k, k2]) if (i) i.onkeydown = e => { if (e.key === 'Enter') submit(); };
    const key = (label, fn, cls = '') => h('button', { class: cls, onclick: () => { fn(); focus.focus(); } }, label);
    const pad = h('div', { class: 'keypad' },
      ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => key(d, () => (focus.value += d))),
      key('CLR', () => (focus.value = ''), 'dim'), key('0', () => (focus.value += '0')), key('⌫', () => (focus.value = focus.value.slice(0, -1)), 'dim'));
    root.replaceChildren(h('div', { class: 'pad', style: { maxWidth: '340px' } }, h('div', { class: 'panel form' },
      h('div', { class: 'hd' }, first ? 'SET THE PROGRAMMER PIN' : 'PROGRAMMER SETUP'),
      h('div', { class: 'dim', style: { fontSize: '12px' } }, first
        ? 'No PIN yet. Pick one the programmers will share: 4 to 12 characters. It unlocks patch, groups, palettes, look editing and config on both controllers. Running the show never needs it.'
        : `Patch, groups, palettes, look editing and config. Locks after ${who.timeoutMin || 30} minutes without Setup work, or on LOCK.`),
      k, k2, pad, h('button', { class: 'on', onclick: submit }, first ? 'SET PIN AND UNLOCK' : 'UNLOCK'), msg)));
    setTimeout(() => k.focus(), 0);
  });
  // Change the PIN (CONFIG page): the current PIN, then the new one twice.
  lx.changePin = () => {
    const ins = ['current PIN', 'new PIN', 'new PIN again'].map(p => h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'off', placeholder: p, style: { width: '100%' } }));
    const msg = h('div', { class: 'mut', style: { fontSize: '11px', minHeight: '14px', marginTop: '6px' } }, '');
    const d = h('dialog', {}, h('div', { class: 'm form' }, h('div', { class: 'hd' }, 'CHANGE THE PROGRAMMER PIN'), ins, msg),
      h('menu', {}, h('button', { onclick: () => d.close() }, 'CANCEL'), h('button', { class: 'on', onclick: async () => {
        if (ins[1].value !== ins[2].value) { msg.textContent = 'THE NEW PINS DIFFER'; return; }
        const r = await backend.call('POST', '/api/setup/pin', { current: ins[0].value, pin: ins[1].value }).catch(() => null);
        if (r?.ok) { d.close(); lx.toast('PROGRAMMER PIN CHANGED'); } else msg.textContent = (r?.message || 'NO ANSWER').toUpperCase();
      } }, 'CHANGE PIN')));
    d.onclose = () => d.remove();
    document.body.append(d); d.showModal(); ins[0].focus();
  };

  // ---------- LOG ----------
  lx.addPage('log', 'LOG', (root) => {
    const ev = lx.events.slice(-300).reverse();
    root.replaceChildren(h('div', { class: 'pad' }, h('div', { class: 'hd' }, 'EVENTS', h('span', { class: 'r' }, `${ev.length}`)),
      h('div', { class: 'log' }, ev.map(e => h('div', { class: e.type }, `${lx.clock(e.t)}  ${(e.space || '').padEnd(10)} ${(e.type || '').toUpperCase().padEnd(8)} ${e.message || e.look || ''}${e.by ? `  · ${e.by}` : ''}`)))));
  });

  // Re-render the clock and shutoff timers once a second.
  setInterval(() => { if (lx.page === 'spaces') schedule(); else renderStat(); }, 1000);
})();
