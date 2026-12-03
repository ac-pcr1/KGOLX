// Studio view: RUNDOWN. A secondary control-room view. One cue per row: a Studio talent look (it brings its set,
// as the Eos macro did) or a B-studio look the PCR calls on request. NEXT pointer, GO / BACK / SKIP.
// Scenic overlays and B studios sit beside it. Any row can also come from the playlist as RossTalk
// "LOOK <space> <look>" (or GET /api/fire?space=..&look=..), shown on each row in EDIT RUNDOWN.
(() => {
  const lx = window.LX, h = lx.h;
  document.head.append(h('style', {}, `
    .rd{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:14px;padding:12px 14px}
    .rd table{width:100%;border-collapse:collapse;font:13px var(--mono)}
    .rd th{text-align:left;font:600 10px var(--mono);letter-spacing:.1em;color:var(--mut);border-bottom:1px solid var(--ln);padding:6px 8px}
    .rd td{padding:10px 8px;border-bottom:1px solid #1d242b;cursor:pointer}
    .rd tr:hover td{background:#151a20}
    .rd tr.live td{background:#10291b}
    .rd tr.live td:first-child{box-shadow:inset 3px 0 0 var(--live)}
    .rd tr.next td{background:#2a230d}
    .rd tr.next td:first-child{box-shadow:inset 3px 0 0 var(--next)}
    .rd .q{color:var(--dim);width:36px}
    .rd .sp{width:110px;color:var(--dim)}
    .rd .sp.b{color:#9cc8ff}
    .rd .st{width:64px}
    .rd .cmd{color:var(--mut);font-size:11px}
    .rd .ed button{padding:3px 7px;font:11px var(--mono)}
    .rd .go{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px}
    .rd .go button{height:64px;font:700 16px var(--mono);letter-spacing:.1em}
    .rd .go .g{grid-column:1/-1;background:#123a22;border-color:var(--live);color:#bff5d4;height:92px;font-size:26px}
    .rd .ov{display:flex;flex-wrap:wrap;gap:4px}
    .rd .ov button{font:12px var(--mono);padding:8px 9px}
    .rd .ov button.live{border-color:var(--live);color:var(--live)}
    .rd .bs{border-top:1px solid var(--ln);padding:8px 0}
    .rd .bs .n{display:flex;align-items:center;gap:6px;font:600 12px var(--mono);margin-bottom:5px}
    .rd .bs .n .tag{margin-left:auto}
    .rd .bs .n .tag.air{margin-left:6px}
    .rd .bs .bk{display:flex;flex-wrap:wrap;gap:4px}
    .rd .bs .bk button{font:11px var(--mono);padding:6px 8px}
    .rd .bs .bk button.cur{border-color:var(--live);color:var(--live)}
    .rd .bs .bk button.add{color:var(--mut);padding:6px 7px}
    .rd .fx{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;align-items:center}
    .rd .fx button{font:12px var(--mono);padding:8px 10px;border-color:#3d2a66}
    .rd .fx button.live{border-color:var(--hit);color:var(--hit)}
    .locked .rd .go button,.locked .rd td{opacity:.5}
  `));
  const KEY = 'lx2.rundown';
  const load = () => { try { const r = JSON.parse(lx.store.get(KEY) || 'null'); return Array.isArray(r) ? r : null; } catch { return null; } };
  const save = r => lx.store.set(KEY, JSON.stringify(r));
  let rows = null, next = 0, editing = false;
  const S0 = () => lx.studio;
  const valid = r => { const S = lx.space(r.space); return S && S.looks.some(l => l.name === r.look); };
  const isLive = r => { const S = lx.space(r.space); return S ? (r.space === S0().id ? lx.isLive(S, r.look) : S.look === r.look) : false; };
  const B = () => lx.state.spaces.filter(s => s.id !== S0().id);

  lx.designs.rundown = (root) => {
    const S = S0();
    if (!rows) rows = (load() || (S.dayparts || []).map(look => ({ space: S.id, look }))).filter(valid);
    rows = rows.filter(valid);
    if (next >= rows.length) next = 0;
    const liveIdx = rows.findIndex(isLive);
    const set = r => { rows = r; save(rows); lx.render(); };
    const go = async () => {
      const r = rows[next]; if (!r) return;
      const res = await lx.fire(r.space, r.look);
      if (res && res.ok !== false && !res.refused) { next = (next + 1) % rows.length; lx.render(); }
    };
    root.className = S.onAir ? 'locked' : '';
    root.replaceChildren(
      lx.studioBar(S),
      h('div', { class: 'rd' },
        h('div', {},
          h('table', {}, h('thead', {}, h('tr', {}, ['Q', 'SPACE', 'CUE', editing ? 'PLAYLIST' : 'SET', '', ''].map(x => h('th', {}, x)))),
            h('tbody', {}, rows.map((r, i) => {
              const Sp = lx.space(r.space), studio = r.space === S.id;
              const d = studio ? lx.def(S.id, r.look) : null;
              const live = isLive(r);
              return h('tr', { class: live ? 'live' : i === next ? 'next' : '', onclick: () => { next = i; lx.render(); }, ondblclick: () => lx.fire(r.space, r.look) },
                h('td', { class: 'q' }, String(i + 1)),
                h('td', { class: 'sp' + (studio ? '' : ' b') }, studio ? 'STUDIO' : Sp.name.toUpperCase()),
                h('td', {}, lx.label(Sp, r.look).toUpperCase()),
                editing ? h('td', { class: 'cmd' }, `LOOK ${r.space} ${r.look}`)
                  : h('td', { class: 'dim' }, !studio || !S.stack ? '' : d?.then?.length ? d.then.map(t => lx.label(S, t)).join(' + ').toUpperCase() : d && !d.base ? 'KEEPS SET' : '—'),
                h('td', { class: 'st' }, live ? h('span', { class: 'tag live' }, 'LIVE') : i === next ? h('span', { class: 'tag prev' }, 'NEXT') : ''),
                editing ? h('td', { class: 'ed', onclick: e => e.stopPropagation() },
                  h('button', { disabled: i === 0, onclick: () => { const c = rows.slice(); [c[i - 1], c[i]] = [c[i], c[i - 1]]; set(c); } }, '▲'),
                  h('button', { disabled: i === rows.length - 1, onclick: () => { const c = rows.slice(); [c[i + 1], c[i]] = [c[i], c[i + 1]]; set(c); } }, '▼'),
                  h('button', { class: 'danger', onclick: () => set(rows.filter((_, j) => j !== i)) }, '✕')) : h('td', {}));
            }))),
          h('div', { class: 'row', style: { marginTop: '8px' } },
            h('span', { class: 'mut m', style: { fontSize: '11px' } }, 'CLICK: SET NEXT · DOUBLE-CLICK: FIRE NOW · SPACE: GO'),
            h('button', { style: { marginLeft: 'auto', padding: '5px 10px', font: '11px var(--mono)' }, class: editing ? 'on' : '', onclick: () => { editing = !editing; lx.render(); } }, editing ? 'DONE' : 'EDIT RUNDOWN'),
            editing ? h('button', { style: { padding: '5px 10px', font: '11px var(--mono)' }, onclick: () => set((S.dayparts || []).map(look => ({ space: S.id, look }))) }, 'RESET') : null,
            editing ? h('select', { style: { font: '11px var(--mono)' }, onchange: e => { if (e.target.value) set([...rows, { space: S.id, look: e.target.value }]); } },
              h('option', { value: '' }, '+ STUDIO CUE'), (S.dayparts || []).map(n => h('option', { value: n }, lx.label(S, n)))) : null),
          S.hits?.length ? h('div', { class: 'fx' }, h('span', { class: 'hd', style: { margin: '0 6px 0 0' } }, 'EFFECTS'),
            S.hits.map(x => { const on = S.chase?.name === x.name; return h('button', { class: on ? 'live' : '', onclick: () => on ? lx.stopHit(S.id) : lx.hit(S.id, x.name) }, x.label.toUpperCase() + (on ? ' ■' : '')); }),
            h('span', { class: 'mut m', style: { fontSize: '11px' } }, 'AUTO-RETURN')) : null),
        h('div', {},
          h('div', { class: 'go' },
            h('button', { class: 'g', onclick: go }, rows[next] ? `GO ${lx.label(lx.space(rows[next].space), rows[next].look).toUpperCase()}` : 'GO'),
            h('button', { onclick: () => { next = (next - 1 + rows.length) % rows.length; lx.render(); } }, 'BACK'),
            h('button', { onclick: () => { next = (next + 1) % rows.length; lx.render(); } }, 'SKIP')),
          h('div', { class: 'hd' }, (S.sections?.specials || 'SCENIC'), h('span', { class: 'r' }, 'OVERLAY')),
          h('div', { class: 'ov' }, (S.specials || []).map(n => h('button', { class: lx.isLive(S, n) ? 'live' : '', onclick: () => lx.fire(S.id, n) }, lx.label(S, n).toUpperCase()))),
          h('div', { class: 'hd', style: { marginTop: '14px' } }, 'B STUDIOS', h('span', { class: 'r' }, editing ? '+ ADDS TO RUNDOWN' : 'ON REQUEST')),
          B().map(Sp => h('div', { class: 'bs' },
            h('div', { class: 'n' }, Sp.name.toUpperCase(), Sp.onAir ? h('span', { class: 'tag air' }, 'AIR') : null,
              h('span', { class: 'tag' + (Sp.look && Sp.look !== 'off' ? ' live' : '') }, Sp.look && Sp.look !== 'off' ? lx.label(Sp, Sp.look).toUpperCase() : 'OFF')),
            h('div', { class: 'bk' }, Sp.looks.map(l => [
              h('button', { class: Sp.look === l.name ? 'cur' : '', onclick: () => lx.fire(Sp.id, l.name) }, l.label.toUpperCase()),
              editing && l.name !== 'off' ? h('button', { class: 'add', title: 'Add to rundown', onclick: () => set([...rows, { space: Sp.id, look: l.name }]) }, '+') : null]).flat()))),
          h('button', { class: 'danger', style: { width: '100%', marginTop: '12px', height: '48px' }, onclick: () => lx.blackout(S.id) }, 'STUDIO BLACKOUT'))));
  };
  document.addEventListener('keydown', e => {
    if (lx.page !== 'studio' || lx.view !== 'rundown' || e.target.matches?.('input,select,textarea')) return;
    if (e.code === 'Space') { e.preventDefault(); document.querySelector('.rd .go .g')?.click(); }
  });
})();
