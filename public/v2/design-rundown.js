// Studio design 2: RUNDOWN. A console-style cue stack: one row per talent look with its set,
// a NEXT pointer, GO / BACK, and a scenic overlay column. Suits an operator running the day in order.
(() => {
  const lx = window.LX, h = lx.h;
  document.head.append(h('style', {}, `
    .rd{display:grid;grid-template-columns:1fr 240px;gap:14px;padding:12px 14px}
    .rd table{width:100%;border-collapse:collapse;font:13px var(--mono)}
    .rd th{text-align:left;font:600 10px var(--mono);letter-spacing:.1em;color:var(--mut);border-bottom:1px solid var(--ln);padding:6px 8px}
    .rd td{padding:10px 8px;border-bottom:1px solid #1d242b;cursor:pointer}
    .rd tr:hover td{background:#151a20}
    .rd tr.live td{background:#10291b}
    .rd tr.live td:first-child{box-shadow:inset 3px 0 0 var(--live)}
    .rd tr.next td{background:#2a230d}
    .rd tr.next td:first-child{box-shadow:inset 3px 0 0 var(--next)}
    .rd .q{color:var(--dim);width:42px}
    .rd .st{width:70px}
    .rd .go{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px}
    .rd .go button{height:72px;font:700 18px var(--mono);letter-spacing:.1em}
    .rd .go .g{grid-column:1/-1;background:#123a22;border-color:var(--live);color:#bff5d4;height:96px;font-size:26px}
    .rd .ov button{display:flex;width:100%;justify-content:space-between;margin:0 0 4px;font:12px var(--mono);padding:9px 10px}
    .rd .ov button.live{border-color:var(--live);color:var(--live)}
    .rd .hits{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
    .rd .hits button{font:12px var(--mono);padding:8px 10px;border-color:#3d2a66}
    .rd .hits button.live{border-color:var(--hit);color:var(--hit)}
    .locked .rd .go button,.locked .rd td{opacity:.5}
  `));
  let next = null;
  lx.studioDesign = (root) => {
    const S = lx.studio;
    const rows = S.dayparts || [];
    const liveIdx = rows.findIndex(n => lx.isLive(S, n));
    if (next == null || !rows.includes(next)) next = rows[(liveIdx + 1) % rows.length] || rows[0];
    const ni = rows.indexOf(next);
    const go = async () => { const n = next; const r = await lx.fire(S.id, n); if (r && r.ok !== false && !r.refused) { next = rows[(rows.indexOf(n) + 1) % rows.length]; lx.render(); } };
    const back = () => { next = rows[(ni - 1 + rows.length) % rows.length]; lx.render(); };
    const adv = () => { next = rows[(ni + 1) % rows.length]; lx.render(); };
    root.className = S.onAir ? 'locked' : '';
    root.replaceChildren(
      lx.studioBar(S),
      h('div', { class: 'rd' },
        h('div', {},
          h('table', {}, h('thead', {}, h('tr', {}, ['Q', 'TALENT', 'SET', 'FADE', ''].map(x => h('th', {}, x)))),
            h('tbody', {}, rows.map((n, i) => {
              const d = lx.def(S.id, n);
              const live = lx.isLive(S, n);
              return h('tr', { class: live ? 'live' : n === next ? 'next' : '', onclick: () => { next = n; lx.render(); }, ondblclick: () => lx.fire(S.id, n) },
                h('td', { class: 'q' }, String(i + 1)),
                h('td', {}, lx.label(S, n).toUpperCase()),
                h('td', { class: 'dim' }, d?.then?.length ? d.then.map(t => lx.label(S, t)).join(' + ').toUpperCase() : d?.base === false || d && !d.base ? 'KEEPS SET' : '—'),
                h('td', { class: 'dim' }, d?.fade != null ? `${d.fade}s` : ''),
                h('td', { class: 'st' }, live ? h('span', { class: 'tag live' }, 'LIVE') : n === next ? h('span', { class: 'tag prev' }, 'NEXT') : ''));
            }))),
          h('div', { class: 'mut m', style: { fontSize: '11px', marginTop: '8px' } }, 'CLICK: SET NEXT · DOUBLE-CLICK: FIRE NOW'),
          S.hits?.length ? h('div', { class: 'hits' }, h('span', { class: 'hd', style: { margin: '0 6px 0 0', alignSelf: 'center' } }, 'HITS'),
            S.hits.map(x => { const on = S.chase?.name === x.name; return h('button', { class: on ? 'live' : '', onclick: () => on ? lx.stopHit(S.id) : lx.hit(S.id, x.name) }, x.label.toUpperCase() + (on ? ' ■' : '')); })) : null),
        h('div', {},
          h('div', { class: 'go' },
            h('button', { class: 'g', onclick: go }, 'GO'),
            h('button', { onclick: back }, 'BACK'), h('button', { onclick: adv }, 'SKIP')),
          h('div', { class: 'hd' }, 'NEXT', h('span', { class: 'r' }, next ? lx.label(S, next).toUpperCase() : '—')),
          h('div', { class: 'hd', style: { marginTop: '14px' } }, (S.sections?.specials || 'SCENIC'), h('span', { class: 'r' }, 'OVERLAY')),
          h('div', { class: 'ov' }, (S.specials || []).map(n => h('button', { class: lx.isLive(S, n) ? 'live' : '', onclick: () => lx.fire(S.id, n) },
            h('span', {}, lx.label(S, n).toUpperCase()), h('span', {}, lx.isLive(S, n) ? 'LIVE' : '')))),
          h('button', { class: 'danger', style: { width: '100%', marginTop: '12px', height: '48px' }, onclick: () => lx.blackout(S.id) }, 'BLACKOUT'))));
  };
  // Space bar = GO when the Studio page has focus (not while typing).
  document.addEventListener('keydown', e => {
    if (lx.page !== 'studio' || e.target.matches?.('input,select,textarea')) return;
    if (e.code === 'Space') { e.preventDefault(); document.querySelector('.rd .go .g')?.click(); }
  });
})();
