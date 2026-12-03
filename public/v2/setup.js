// KGOLX panel v2: the programmer's Setup screens. PATCH (fixtures: channel, universe/address, mode, label),
// GROUPS (saved fixture selections) and PALETTES (intensity, colour and preset values, applied to groups in
// Edit). These pages exist only in programmer mode (see core.js); the controller refuses their API without the
// programmer key. Every change is saved on the controller (rig.json), goes to the peer copy, and is sent to the
// KGO 3D link; RESET TO SHOW FILE goes back to the station file's patch.
(() => {
  const lx = window.LX; if (!lx) return;
  const { h, backend } = lx;
  const su = { space: null, rig: null, loading: false, ver: 0, filter: '', group: null, kind: 'cp', pal: null, form: {}, gform: {}, pform: null };

  const spaces = () => lx.state?.spaces || [];
  async function load(id = su.space) {
    if (!id) return;
    su.loading = true;
    const r = await backend.call('GET', `/api/setup/${id}/rig`).catch(e => ({ ok: false, message: e.message }));
    su.loading = false;
    if (id !== su.space) return;
    if (r && r.ok === false) { su.rig = null; su.err = r.message; } else { su.rig = r; su.err = null; }
    su.ver++; lx.render();
  }
  (lx.onRig ||= []).push(m => { if (!m.space || m.space === su.space) load(); });
  function ensure() {
    if (!su.space) su.space = (spaces().find(s => s.id === lx.studio?.id) || spaces()[0])?.id;
    if (su.space && !su.rig && !su.loading && !su.err) load();
  }
  // Run a Setup edit through lx.act (on-air lockout asks first), then reload the rig.
  async function edit(action, args) {
    const r = await lx.act(`/api/setup/${su.space}/${action}`, { args });
    if (r && r.ok !== false && !r.refused) { if (r.message) lx.toast(r.message.toUpperCase()); await load(); }
    return r;
  }
  const check = (action, args) => backend.call('POST', `/api/setup/${su.space}/check/${action}`, { args });
  const fxLabel = f => `${f[0]}${f[4] ? ' ' + f[4] : ''}`;
  const prof = id => su.rig?.profiles?.[id] || su.rig?.fixtureTypes?.[id];
  const groupsOf = () => {
    const m = new Map();
    for (const [g, d] of Object.entries(su.rig?.groups || {})) for (const c of d.fixtures || []) (m.get(c) || m.set(c, []).get(c)).push(d.label || g);
    return m;
  };
  // Re-render only when the data changed (keeps typing and scroll position while the live state ticks).
  const fresh = (root, tag) => { const k = `${tag}|${su.space}|${su.ver}|${su.err || ''}`; if (root.dataset.k === k) return false; root.dataset.k = k; return true; };
  const spaceBar = (extra) => h('div', { class: 'row', style: { marginBottom: '10px' } },
    h('div', { class: 'seg' }, h('span', { class: 'mut' }, 'SPACE'), spaces().map(s => h('button', { class: s.id === su.space ? 'sel' : '', onclick: () => { su.space = s.id; su.rig = null; su.err = null; su.group = null; su.pal = null; su.pform = null; su.ver++; ensure(); lx.render(); } }, s.name.toUpperCase()))),
    extra);
  const editedTag = () => su.rig?.edited
    ? h('span', { class: 'tag warn', title: `Edited ${su.rig.editedAt || ''} by ${su.rig.editedBy || ''}` }, 'EDITED ON THE CONTROLLER')
    : h('span', { class: 'tag' }, 'AS THE STATION FILE');
  const resetBtn = () => su.rig?.edited ? h('button', { class: 'danger', onclick: async () => {
    if (!(await lx.confirm(`RESET ${su.rig.name.toUpperCase()} PATCH, GROUPS AND PALETTES TO THE STATION FILE? EVERY SETUP EDIT IN THIS SPACE IS LOST.`, 'RESET'))) return;
    const r = await lx.act(`/api/setup/${su.space}/reset`, {}); if (r && r.ok !== false) { lx.toast(r.message?.toUpperCase() || 'RESET'); await load(); }
  } }, 'RESET TO STATION FILE') : null;
  const wait = (root) => { root.replaceChildren(h('div', { class: 'pad dim' }, su.err ? su.err.toUpperCase() : 'LOADING…')); };
  const listDialog = (title, sections, yes) => {
    const body = h('div', {}, h('div', {}, title), sections.filter(([, l]) => l.length).map(([hd, l]) => h('div', { style: { marginTop: '10px' } }, h('div', { class: 'dim' }, hd), h('ul', {}, l.map(x => h('li', {}, x))))));
    return new Promise(res => {
      const d = h('dialog', {}, h('div', { class: 'm' }, body),
        h('menu', {}, h('button', { onclick: () => d.close('no') }, 'CANCEL'), yes ? h('button', { class: 'danger solid', onclick: () => d.close('yes') }, yes) : null));
      d.onclose = () => { res(d.returnValue === 'yes'); d.remove(); };
      document.body.append(d); d.showModal();
    });
  };

  // ---------- PATCH ----------
  function profileOptions(sel) {
    const types = Object.entries(su.rig.fixtureTypes || {}), lib = Object.entries(su.rig.profiles || {}).filter(([id, t]) => t.library && !su.rig.fixtureTypes[id]);
    const opt = ([id, t]) => h('option', { value: id, selected: id === sel }, `${t.model || id}${t.footprint ? ` · ${t.footprint} ch` : ''}${t.unconfirmed ? ' · UNCONFIRMED' : ''}`);
    return [h('option', { value: '' }, '— pick a mode —'),
      h('optgroup', { label: 'In this rig' }, types.sort((a, b) => String(a[1].model).localeCompare(b[1].model)).map(opt)),
      lib.length ? h('optgroup', { label: 'Library (check on a fixture first)' }, lib.map(opt)) : null];
  }
  function profileNote(id) {
    const t = prof(id); if (!t) return h('div', { class: 'note' }, 'The mode sets how many addresses the fixture takes and what each one does.');
    return h('div', { class: 'note' },
      h('div', {}, h('b', {}, t.model), ` · ${t.footprint} address${t.footprint > 1 ? 'es' : ''}`, t.unconfirmed ? h('span', { class: 'tag unc', style: { marginLeft: '6px' } }, 'UNCONFIRMED') : null),
      h('div', { class: 'mut' }, (t.params || []).map(p => `${p[1]} ${p[0]}${p[2] > 1 ? ' (16b)' : ''}`).join(' · ')),
      t.unconfirmed ? h('div', { style: { color: 'var(--warn)' } }, 'Channel layout not confirmed on a real fixture. Step through the channels on the fixture before using it on air.') : null,
      t.note ? h('div', { class: 'mut' }, t.note) : null);
  }
  function nextFree(u, size, from = 1) {
    const used = new Set();
    for (const f of su.rig.fixtures) if (Number(f[2]) === Number(u)) { const n = Math.max(1, prof(f[1])?.footprint || 1); for (let i = 0; i < n; i++) used.add(f[3] + i); }
    for (let a = Math.max(1, from); a + size - 1 <= 512; a++) { let ok = true; for (let i = 0; i < size; i++) if (used.has(a + i)) { ok = false; a += i; break; } if (ok) return a; }
    return null;
  }
  function fixtureDialog(f) {
    const F = { label: f[4] || '', type: f[1], universe: f[2], address: f[3] };
    const lb = h('input', { value: F.label }), tp = h('select', {}, profileOptions(F.type)), un = h('input', { type: 'number', min: 1, value: F.universe, style: { width: '80px' } }), ad = h('input', { type: 'number', min: 1, max: 512, value: F.address, style: { width: '80px' } });
    const note = h('div', {}, profileNote(F.type)); tp.onchange = () => note.replaceChildren(profileNote(tp.value));
    const d = h('dialog', {}, h('div', { class: 'm form', style: { minWidth: '380px' } },
      h('div', { class: 'hd' }, `CHANNEL ${f[0]}`),
      h('label', {}, 'LABEL', lb), h('label', {}, 'MODE (PROFILE)', tp), note,
      h('div', { class: 'two' }, h('label', {}, 'UNIVERSE', un), h('label', {}, 'ADDRESS', ad))),
      h('menu', {}, h('button', { onclick: () => d.close('no') }, 'CANCEL'), h('button', { class: 'on', onclick: () => d.close('yes') }, 'UPDATE')));
    d.onclose = async () => {
      const yes = d.returnValue === 'yes'; d.remove();
      if (yes) await edit('editFixture', { channel: f[0], label: lb.value.trim(), type: tp.value, universe: Number(un.value), address: Number(ad.value) });
    };
    document.body.append(d); d.showModal();
  }
  async function deleteFixture(f) {
    const c = await check('deleteFixture', { channel: f[0] });
    if (c && c.ok === false) return lx.toast(c.message?.toUpperCase() || 'REFUSED', true);
    const ok = await listDialog(`DELETE CHANNEL ${fxLabel(f).toUpperCase()} FROM THE PATCH?`, [
      ['IT COMES OUT OF THESE GROUPS', (c.groups || []).map(g => su.rig.groups[g]?.label || g)],
      ['ITS RECORDED LEVELS COME OUT OF THESE LOOKS (AS NEW VERSIONS, SO YOU CAN ROLL BACK)', (c.looks || []).map(l => `${l.label} (${l.why})`)],
    ], 'DELETE');
    if (ok) await edit('deleteFixture', { channel: f[0] });
  }
  function fixtureRows(tbody) {
    const q = su.filter.trim().toLowerCase(), gm = groupsOf();
    const list = su.rig.fixtures.filter(f => !q || `${f[0]} ${f[4] || ''} ${prof(f[1])?.model || ''} ${f[2]}/${f[3]} ${(gm.get(f[0]) || []).join(' ')}`.toLowerCase().includes(q));
    const shown = list.slice(0, su.showAll ? list.length : 250);
    tbody.replaceChildren(...shown.map(f => {
      const t = prof(f[1]);
      return h('tr', {}, h('td', {}, String(f[0])), h('td', {}, f[4] || ''),
        h('td', {}, t?.model || f[1], t?.unconfirmed ? h('span', { class: 'tag unc', style: { marginLeft: '6px' } }, 'UNCONFIRMED') : null),
        h('td', {}, `${f[2]}/${f[3]}${t?.footprint > 1 ? `-${f[3] + t.footprint - 1}` : ''}`),
        h('td', { class: 'dim' }, (gm.get(f[0]) || []).slice(0, 3).join(', ') + ((gm.get(f[0]) || []).length > 3 ? ` +${gm.get(f[0]).length - 3}` : '')),
        h('td', { class: 'act' }, h('button', { onclick: () => fixtureDialog(f) }, 'EDIT'), ' ', h('button', { class: 'danger', onclick: () => deleteFixture(f) }, 'DELETE')));
    }), list.length > shown.length ? h('tr', {}, h('td', { colspan: 6 }, h('button', { onclick: () => { su.showAll = true; fixtureRows(tbody); } }, `SHOW ALL ${list.length}`))) : null);
    return list.length;
  }
  lx.addPage('patch', 'PATCH', (root) => {
    ensure();
    if (!su.rig) return wait(root);
    if (!fresh(root, 'patch')) return;
    const F = su.form;
    F.universe ??= Object.values(su.rig.groups || {}).find(g => g.u)?.u || su.rig.fixtures[0]?.[2] || 1;
    const ch = h('input', { type: 'number', min: 1, value: F.channel ?? '', oninput: e => (F.channel = e.target.value), style: { width: '100%' } });
    const cnt = h('input', { type: 'number', min: 1, max: 100, value: F.count ?? 1, oninput: e => (F.count = e.target.value), style: { width: '100%' } });
    const tp = h('select', { onchange: e => { F.type = e.target.value; note.replaceChildren(profileNote(F.type)); } }, profileOptions(F.type));
    const note = h('div', {}, profileNote(F.type));
    const un = h('input', { type: 'number', min: 1, value: F.universe, oninput: e => (F.universe = e.target.value), style: { width: '100%' } });
    const ad = h('input', { type: 'number', min: 1, max: 512, value: F.address ?? '', oninput: e => (F.address = e.target.value), style: { width: '100%' } });
    const lb = h('input', { value: F.label ?? '', placeholder: 'e.g. Key Cam L', oninput: e => (F.label = e.target.value) });
    const gp = h('select', { onchange: e => (F.group = e.target.value) }, h('option', { value: '' }, '— none —'), Object.entries(su.rig.groups).map(([g, d]) => h('option', { value: g, selected: g === F.group }, d.label || g)));
    const maxCh = Math.max(0, ...su.rig.fixtures.map(f => f[0]));
    const tbody = h('tbody', {});
    const flt = h('input', { placeholder: 'filter: channel, label, mode, 2/101, group', value: su.filter, style: { width: '320px' }, oninput: e => { su.filter = e.target.value; su.showAll = false; count.textContent = `${fixtureRows(tbody)}`; } });
    const count = h('span', { class: 'r' }, '');
    root.replaceChildren(h('div', { class: 'pad' },
      spaceBar([editedTag(), resetBtn()]),
      h('div', { class: 'setup' },
        h('div', { class: 'panel form' },
          h('div', { class: 'hd' }, 'ADD FIXTURE'),
          h('div', { class: 'two' }, h('label', {}, 'CHANNEL', ch), h('label', {}, 'HOW MANY', cnt)),
          h('button', { onclick: () => { F.channel = maxCh + 1; ch.value = F.channel; } }, `NEXT FREE CHANNEL (${maxCh + 1})`),
          h('label', {}, 'MODE (PROFILE)', tp), note,
          h('div', { class: 'two' }, h('label', {}, 'UNIVERSE', un), h('label', {}, 'START ADDRESS', ad)),
          h('button', { onclick: () => { const t = prof(F.type); if (!t) return lx.toast('PICK A MODE FIRST', true); const a = nextFree(F.universe, (t.footprint || 1) * Math.max(1, Number(F.count) || 1)); if (!a) return lx.toast(`NO ROOM ON UNIVERSE ${F.universe}`, true); F.address = a; ad.value = a; } }, 'NEXT FREE ADDRESS'),
          h('label', {}, 'LABEL', lb),
          h('label', {}, 'ADD TO GROUP', gp),
          h('button', { class: 'on', onclick: async () => {
            if (!F.type) return lx.toast('PICK A MODE', true);
            const r = await edit('addFixture', { channel: Number(F.channel), count: Number(F.count) || 1, type: F.type, universe: Number(F.universe), address: Number(F.address), label: (F.label || '').trim(), group: F.group || undefined });
            if (r && r.ok !== false && !r.refused) { F.channel = ''; F.address = ''; F.label = ''; }
          } }, 'PATCH'),
          h('div', { class: 'note' }, 'Channel is the Eos channel number. A fixture can\'t overlap another one\'s addresses, in this space or any other.')),
        h('div', { class: 'panel' },
          h('div', { class: 'hd' }, 'FIXTURES', count),
          h('div', { class: 'row', style: { marginBottom: '8px' } }, flt),
          h('div', { class: 'scroll' }, h('table', { class: 't' }, h('thead', {}, h('tr', {}, ['CH', 'LABEL', 'MODE', 'U/ADDR', 'GROUPS', ''].map(x => h('th', {}, x)))), tbody))))));
    count.textContent = `${fixtureRows(tbody)}`;
  });

  // ---------- GROUPS ----------
  lx.addPage('groups', 'GROUPS', (root) => {
    ensure();
    if (!su.rig) return wait(root);
    if (!fresh(root, 'groups')) return;
    const G = su.gform, gs = Object.entries(su.rig.groups);
    if (su.group && !su.rig.groups[su.group]) su.group = null;
    const nl = h('input', { value: G.label ?? '', placeholder: 'e.g. Set LEDs left', oninput: e => (G.label = e.target.value) });
    const nc = h('input', { value: G.channels ?? '', placeholder: '101-110, 205 (optional)', oninput: e => (G.channels = e.target.value) });
    const g = su.group && su.rig.groups[su.group];
    const byCh = new Map(su.rig.fixtures.map(f => [f[0], f]));
    let detail = h('div', { class: 'panel dim' }, 'PICK A GROUP, OR MAKE A NEW ONE');
    if (g) {
      const rn = h('input', { value: g.label || su.group, style: { width: '260px' } });
      const add = h('input', { placeholder: '101-110, 205', style: { width: '200px' } });
      detail = h('div', { class: 'panel' },
        h('div', { class: 'hd' }, (g.label || su.group).toUpperCase(), h('span', { class: 'r' }, `${su.group} · ${g.u ? `UNIVERSE ${g.u}` : 'EMPTY'}`)),
        g.locked ? h('div', { class: 'note', style: { color: 'var(--warn)', marginBottom: '8px' } }, g.locked) : null,
        h('div', { class: 'row', style: { marginBottom: '8px' } }, rn, h('button', { onclick: () => edit('editGroup', { group: su.group, label: rn.value }) }, 'RENAME')),
        h('div', { class: 'row', style: { marginBottom: '10px' } }, add,
          h('button', { class: 'on', onclick: () => edit('assign', { group: su.group, channels: add.value }) }, 'ADD CHANNELS'),
          h('button', { onclick: () => edit('unassign', { group: su.group, channels: add.value }) }, 'TAKE OUT')),
        h('div', { class: 'scroll', style: { maxHeight: '46vh' } }, h('table', { class: 't' },
          h('thead', {}, h('tr', {}, ['CH', 'LABEL', 'MODE', 'U/ADDR', ''].map(x => h('th', {}, x)))),
          h('tbody', {}, (g.fixtures || []).map(c => byCh.get(c)).filter(Boolean).map(f => h('tr', {}, h('td', {}, String(f[0])), h('td', {}, f[4] || ''), h('td', {}, prof(f[1])?.model || f[1]), h('td', {}, `${f[2]}/${f[3]}`),
            h('td', { class: 'act' }, h('button', { onclick: () => edit('unassign', { group: su.group, channels: String(f[0]) }) }, 'REMOVE'))))))),
        (g.looks || []).length ? h('div', { class: 'note', style: { marginTop: '8px' } }, `USED BY ${g.looks.length} LOOK${g.looks.length > 1 ? 'S' : ''}: ${g.looks.join(', ')}`) : null,
        h('div', { class: 'row', style: { marginTop: '12px' } }, h('button', { class: 'danger', disabled: !!g.locked, title: g.locked || '', onclick: async () => {
          const c = await check('deleteGroup', { group: su.group });
          if (c && c.ok === false) return lx.toast(c.message?.toUpperCase() || 'REFUSED', true);
          const ok = await listDialog(`DELETE GROUP ${(g.label || su.group).toUpperCase()}? THE FIXTURES STAY PATCHED.`, [['THESE LOOKS USE IT, AND LOSE THAT PART', (c.looks || []).map(l => `${l.label} (${l.why})`)]], 'DELETE');
          if (ok) { await edit('deleteGroup', { group: su.group }); su.group = null; su.ver++; lx.render(); }
        } }, 'DELETE GROUP')));
    }
    root.replaceChildren(h('div', { class: 'pad' },
      spaceBar([editedTag(), resetBtn()]),
      h('div', { class: 'setup' },
        h('div', {},
          h('div', { class: 'panel form', style: { marginBottom: '10px' } },
            h('div', { class: 'hd' }, 'NEW GROUP'),
            h('label', {}, 'LABEL', nl), h('label', {}, 'CHANNELS', nc),
            h('button', { class: 'on', onclick: async () => {
              const r = await edit('createGroup', { label: (G.label || '').trim(), channels: G.channels || '' });
              if (r && r.ok !== false && !r.refused) { su.group = r.group; su.gform = {}; su.ver++; lx.render(); }
            } }, 'CREATE'),
            h('div', { class: 'note' }, 'A group is a saved selection of fixtures, like an Eos group. It plays on one universe.')),
          h('div', { class: 'panel' }, h('div', { class: 'hd' }, 'GROUPS', h('span', { class: 'r' }, String(gs.length))),
            h('div', { class: 'scroll' }, h('table', { class: 't' }, h('thead', {}, h('tr', {}, ['GROUP', 'U', 'FIX', 'LOOKS'].map(x => h('th', {}, x)))),
              h('tbody', {}, gs.map(([n, d]) => h('tr', { class: `click${n === su.group ? ' sel' : ''}`, onclick: () => { su.group = n; su.ver++; lx.render(); } },
                h('td', {}, d.label || n, d.locked ? h('span', { class: 'tag', style: { marginLeft: '6px' }, title: d.locked }, 'LOCKED') : null),
                h('td', {}, d.u ?? '—'), h('td', {}, String((d.fixtures || []).length)), h('td', {}, String((d.looks || []).length))))))))),
        detail)));
  });

  // ---------- PALETTES ----------
  const KINDS = [['ip', 'INTENSITY', 'IP'], ['cp', 'COLOUR', 'CP'], ['pr', 'PRESET', 'PR']];
  const short = k => KINDS.find(x => x[0] === k)?.[2] || k.toUpperCase();
  // An approximate swatch for a colour palette, from its first set of values.
  function swatch(p) {
    const v = { ...(p.all || {}), ...(Object.values(p.byType || {})[0] || {}), ...(Object.values(p.byFixture || {})[0] || {}) };
    const n = Object.fromEntries(Object.entries(v).map(([k, x]) => [k.toLowerCase().replace(/[^a-z]/g, ''), x / 100]));
    let r = 0, g = 0, b = 0, any = false;
    const add = (k, rr, gg, bb) => { if (n[k] != null) { r += n[k] * rr; g += n[k] * gg; b += n[k] * bb; any = true; } };
    add('red', 1, 0, 0); add('green', 0, 1, 0); add('blue', 0, 0, 1); add('white', 1, 1, 1); add('amber', 1, .75, 0); add('lime', .7, 1, 0);
    add('coolwhite', .85, .92, 1); add('warmwhite', 1, .8, .55);
    if (!any && n.colortemperature != null) { const t = n.colortemperature; r = 1; g = .75 + .2 * t; b = .45 + .55 * t; any = true; }
    if (!any) return null;
    const m = Math.max(r, g, b, 1e-6), c = x => Math.round(Math.min(1, x / m) * 255);
    return `rgb(${c(r)},${c(g)},${c(b)})`;
  }
  function paramChoices(kind) {
    const names = new Set();
    for (const f of su.rig.fixtures) for (const p of prof(f[1])?.params || []) if (kind === 'pr' || p[3] === 3) names.add(p[0]);
    return [...names].sort();
  }
  lx.addPage('palettes', 'PALETTES', (root) => {
    ensure();
    if (!su.rig) return wait(root);
    if (!fresh(root, `pal|${su.kind}|${su.pal}`)) return;
    const pals = su.rig.palettes?.[su.kind] || {};
    const list = Object.entries(pals).sort((a, b) => Number(a[0]) - Number(b[0]));
    if (su.pal != null && su.pal !== 'new' && !pals[su.pal]) su.pal = null;
    const P = su.pform ||= su.pal && pals[su.pal] ? structuredClone({ id: su.pal, ...pals[su.pal] }) : { id: '', label: '', all: {} };
    let editor = h('div', { class: 'panel dim' }, 'PICK A PALETTE, OR + NEW');
    if (su.pal != null) {
      const isNew = su.pal === 'new';
      const id = h('input', { value: P.id ?? '', placeholder: 'next free', disabled: !isNew, oninput: e => (P.id = e.target.value), style: { width: '100%' } });
      const lb = h('input', { value: P.label ?? '', oninput: e => (P.label = e.target.value) });
      const lv = h('input', { type: 'number', min: 0, max: 100, value: P.level ?? '', placeholder: su.kind === 'ip' ? 'required' : 'leave empty to keep levels', oninput: e => (P.level = e.target.value === '' ? null : Number(e.target.value)), style: { width: '100%' } });
      const rows = h('div', { class: 'form' });
      const paint = () => rows.replaceChildren(...Object.entries(P.all || {}).map(([k, v]) => h('div', { class: 'row' },
        h('span', { style: { minWidth: '150px', font: '12px var(--mono)' } }, k),
        h('input', { type: 'number', min: 0, max: 100, value: v, style: { width: '80px' }, oninput: e => { P.all[k] = Number(e.target.value); } }), h('span', { class: 'mut' }, '%'),
        h('button', { onclick: () => { delete P.all[k]; paint(); } }, '×'))));
      paint();
      const pick = h('select', {}, paramChoices(su.kind).filter(n => !(n in (P.all || {}))).map(n => h('option', { value: n }, n)));
      const eosN = Object.keys(P.byFixture || {}).length, typeN = Object.keys(P.byType || {}).length;
      editor = h('div', { class: 'panel form' },
        h('div', { class: 'hd' }, isNew ? `NEW ${short(su.kind)}` : `${short(su.kind)} ${su.pal}`, P.eos ? h('span', { class: 'r' }, `FROM EOS ${P.eos}`) : null),
        h('div', { class: 'two' }, h('label', {}, 'NUMBER', id), h('label', {}, 'LEVEL %', lv)),
        h('label', {}, 'LABEL', lb),
        su.kind !== 'ip' ? h('div', {}, h('div', { class: 'dim', style: { font: '11px var(--mono)', margin: '4px 0' } }, 'VALUES FOR EVERY FIXTURE THAT HAS THEM'), rows,
          h('div', { class: 'row', style: { marginTop: '6px' } }, pick, h('button', { onclick: () => { if (!pick.value) return; (P.all ||= {})[pick.value] = 100; su.ver++; lx.render(); } }, 'ADD VALUE'))) : null,
        eosN || typeN ? h('div', { class: 'note' }, `Also holds ${eosN ? `values for ${eosN} fixture${eosN > 1 ? 's' : ''}` : ''}${eosN && typeN ? ' and ' : ''}${typeN ? `values for ${typeN} fixture type${typeN > 1 ? 's' : ''}` : ''}, as recorded on Eos. Those win over the values above for those fixtures.`) : null,
        h('div', { class: 'row' },
          h('button', { class: 'on', onclick: async () => {
            const r = await edit('savePalette', { kind: su.kind, id: isNew ? (P.id || '') : su.pal, label: P.label, level: P.level ?? null, all: P.all || {} });
            if (r && r.ok !== false && !r.refused) { su.pal = r.id; su.pform = null; su.ver++; lx.render(); }
          } }, isNew ? 'RECORD' : 'UPDATE'),
          !isNew ? h('button', { class: 'danger', onclick: async () => {
            const c = await check('deletePalette', { kind: su.kind, id: su.pal });
            if (c && c.ok === false) return lx.toast(c.message?.toUpperCase() || 'REFUSED', true);
            const ok = await listDialog(`DELETE ${short(su.kind)} ${su.pal} ${(P.label || '').toUpperCase()}?`, [['THESE LOOKS USE IT, AND LOSE THAT PART', (c.looks || []).map(l => l.label)]], 'DELETE');
            if (ok) { await edit('deletePalette', { kind: su.kind, id: su.pal }); su.pal = null; su.pform = null; su.ver++; lx.render(); }
          } }, 'DELETE') : null),
        h('div', { class: 'note' }, 'Apply palettes to groups in EDIT. Looks keep a reference, so updating a palette updates every look that uses it.'));
    }
    root.replaceChildren(h('div', { class: 'pad' },
      spaceBar([h('div', { class: 'seg' }, KINDS.map(([k, l]) => h('button', { class: su.kind === k ? 'sel' : '', onclick: () => { su.kind = k; su.pal = null; su.pform = null; su.ver++; lx.render(); } }, l))), editedTag(), resetBtn()]),
      h('div', { class: 'note', style: { marginBottom: '8px' } }, 'Focus and beam palettes are for moving lights; this rig has none, so they are not shown.'),
      h('div', { class: 'setup' },
        h('div', { class: 'panel' }, h('div', { class: 'hd' }, `${KINDS.find(x => x[0] === su.kind)[1]} PALETTES`, h('span', { class: 'r' }, String(list.length))),
          h('div', { class: 'pals scroll' },
            h('button', { class: su.pal === 'new' ? 'sel' : '', onclick: () => { su.pal = 'new'; su.pform = null; su.ver++; lx.render(); } }, h('b', {}, '+ NEW'), h('span', {}, 'record')),
            list.map(([id, p]) => { const sw = su.kind !== 'ip' ? swatch(p) : null; return h('button', { class: su.pal === id ? 'sel' : '', title: p.label, onclick: () => { su.pal = id; su.pform = null; su.ver++; lx.render(); } },
              h('b', {}, `${short(su.kind)} ${id}`), h('span', {}, p.label || ''), sw ? h('i', { class: 'sw', style: { background: sw } }) : p.level != null ? h('span', {}, `${p.level}%`) : null); }))),
        editor)));
  });
})();
