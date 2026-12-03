// Studio design 3: DUAL PLAYBACK. TALENT and SCENIC as two side-by-side cue lists, each with its own
// pending selection and GO, plus a hits strip. Mirrors how the Eos macros layered talent over set.
(() => {
  const lx = window.LX, h = lx.h;
  document.head.append(h('style', {}, `
    .du{display:grid;grid-template-columns:1fr 1fr;gap:14px;padding:12px 14px}
    .du .pb{background:var(--p1);border:1px solid var(--ln);border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px}
    .du .cur{font:700 20px var(--mono);letter-spacing:.04em;padding:8px 10px;border-radius:6px;background:#10291b;border:1px solid var(--live);min-height:46px}
    .du .cur small{display:block;font:500 10px var(--mono);color:var(--live);letter-spacing:.1em}
    .du .list button{display:flex;width:100%;justify-content:space-between;margin:0 0 4px;font:13px var(--mono);padding:9px 10px}
    .du .list button.live{border-color:var(--live);color:var(--live)}
    .du .list button.pend{border-color:var(--next);background:#2a230d}
    .du .gorow{display:grid;grid-template-columns:2fr 1fr;gap:8px}
    .du .gorow button{height:62px;font:700 18px var(--mono);letter-spacing:.1em}
    .du .gorow .g{background:#123a22;border-color:var(--live);color:#bff5d4}
    .du .strip{grid-column:1/-1;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
    .du .strip button{font:700 12px var(--mono);padding:12px 14px;border-color:#3d2a66}
    .du .strip button.live{border-color:var(--hit);background:#21153b}
    .du .strip .bo{margin-left:auto;background:#2a0e0c;border-color:#7a2621;color:#ffb4ae;padding:12px 22px}
    .locked .du .gorow button,.locked .du .list button{opacity:.5}
  `));
  const pend = { talent: null, scenic: null };
  const col = (S, key, title, names) => {
    const live = names.filter(n => lx.isLive(S, n));
    if (pend[key] && !names.includes(pend[key])) pend[key] = null;
    const p = pend[key];
    return h('div', { class: 'pb' },
      h('div', { class: 'hd' }, title, h('span', { class: 'r' }, `${names.length} CUES`)),
      h('div', { class: 'cur' }, h('small', {}, 'LIVE'), live.length ? live.map(n => lx.label(S, n).toUpperCase()).join(' + ') : '—'),
      h('div', { class: 'list' }, names.map(n => h('button', {
        class: lx.isLive(S, n) ? 'live' : n === p ? 'pend' : '',
        onclick: () => { pend[key] = pend[key] === n ? null : n; lx.render(); },
      }, h('span', {}, lx.label(S, n).toUpperCase()), h('span', { class: 'mut' }, lx.isLive(S, n) ? 'LIVE' : n === p ? 'PENDING' : '')))),
      h('div', { class: 'gorow' },
        h('button', { class: 'g', disabled: !p, onclick: async () => { const r = await lx.fire(S.id, p); if (r && r.ok !== false && !r.refused) { pend[key] = null; lx.render(); } } }, p ? `GO ${lx.label(S, p).toUpperCase()}` : 'GO'),
        h('button', { disabled: !p, onclick: () => { pend[key] = null; lx.render(); } }, 'CLEAR')));
  };
  lx.studioDesign = (root) => {
    const S = lx.studio;
    const sec = S.sections || { dayparts: 'TALENT', specials: 'SCENIC' };
    root.className = S.onAir ? 'locked' : '';
    root.replaceChildren(
      lx.studioBar(S),
      h('div', { class: 'du' },
        col(S, 'talent', `${sec.dayparts} · BASE (BRINGS ITS SET)`, S.dayparts || []),
        col(S, 'scenic', `${sec.specials} · OVERLAY`, S.specials || []),
        h('div', { class: 'strip' }, h('span', { class: 'hd', style: { margin: 0 } }, 'HITS'),
          (S.hits || []).map(x => { const on = S.chase?.name === x.name; return h('button', { class: on ? 'live' : '', onclick: () => on ? lx.stopHit(S.id) : lx.hit(S.id, x.name) }, x.label.toUpperCase() + (on ? ' ■ STOP' : '')); }),
          h('button', { class: 'bo', onclick: () => lx.blackout(S.id) }, 'BLACKOUT'))));
  };
})();
