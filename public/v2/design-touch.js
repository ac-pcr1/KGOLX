// Studio design 1: TOUCH. Big tiles in three rows (TALENT, SCENIC, HITS) for a control-room touchscreen.
// One tap fires. Talent looks bring their set with them; scenic tiles overlay the set only.
(() => {
  const lx = window.LX, h = lx.h;
  document.head.append(h('style', {}, `
    .tch{padding:12px 14px;display:grid;grid-template-columns:1fr 170px;gap:14px}
    .tch .rows{display:grid;gap:14px;align-content:start}
    .tch .tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}
    .tch .tile{height:86px;display:flex;flex-direction:column;justify-content:space-between;align-items:flex-start;text-align:left;padding:10px;font:700 15px var(--mono);letter-spacing:.04em;background:var(--p2);border-radius:8px}
    .tch .tile small{font:500 10px var(--mono);color:var(--dim);letter-spacing:.08em}
    .tch .tile.live{background:#10291b;border-color:var(--live);box-shadow:inset 0 0 0 2px var(--live)}
    .tch .tile.live small{color:var(--live)}
    .tch .tile.hit{border-color:#3d2a66}
    .tch .tile.hit.live{background:#21153b;border-color:var(--hit);box-shadow:inset 0 0 0 2px var(--hit)}
    .tch .side{display:grid;gap:8px;align-content:start}
    .tch .side button{height:64px;font:700 13px var(--mono);letter-spacing:.08em}
    .tch .side .bo{background:#2a0e0c;border-color:#7a2621;color:#ffb4ae}
    .tch .side .kv{margin-top:6px}
    .locked .tch .tile{opacity:.5}
  `));
  const tile = (S, name, sub, cls, onclick) => h('button', { class: `tile ${cls}`, onclick }, lx.label(S, name).toUpperCase(), h('small', {}, sub));
  lx.studioDesign = (root) => {
    const S = lx.studio;
    const sec = S.sections || { dayparts: 'TALENT', specials: 'SCENIC' };
    root.className = S.onAir ? 'locked' : '';
    root.replaceChildren(
      lx.studioBar(S),
      h('div', { class: 'tch' },
        h('div', { class: 'rows' },
          h('div', {}, h('div', { class: 'hd' }, sec.dayparts, h('span', { class: 'r' }, 'BASE + SET')),
            h('div', { class: 'tiles' }, (S.dayparts || []).map(n => {
              const d = lx.def(S.id, n), then = d?.then?.map(t => lx.label(S, t)).join(' + ');
              return tile(S, n, lx.isLive(S, n) ? 'LIVE' : then ? `+ ${then.toUpperCase()}` : '', lx.isLive(S, n) ? 'live' : '', () => lx.fire(S.id, n));
            }))),
          h('div', {}, h('div', { class: 'hd' }, sec.specials, h('span', { class: 'r' }, 'OVERLAY')),
            h('div', { class: 'tiles' }, (S.specials || []).map(n => tile(S, n, lx.isLive(S, n) ? 'LIVE' : '', lx.isLive(S, n) ? 'live' : '', () => lx.fire(S.id, n))))),
          S.hits?.length ? h('div', {}, h('div', { class: 'hd' }, 'HITS', h('span', { class: 'r' }, 'RETURNS TO LIVE LOOK')),
            h('div', { class: 'tiles' }, S.hits.map(x => {
              const on = S.chase?.name === x.name;
              return h('button', { class: `tile hit${on ? ' live' : ''}`, onclick: () => on ? lx.stopHit(S.id) : lx.hit(S.id, x.name) },
                x.label.toUpperCase(), h('small', {}, on ? (x.loop ? 'RUNNING · TAP STOP' : `${S.chase.remainingSec ?? ''}s`) : x.loop ? 'LOOP' : `${x.runSec}s`));
            }))) : null),
        h('div', { class: 'side' },
          h('button', { class: 'bo', onclick: () => lx.blackout(S.id) }, 'BLACKOUT'),
          h('button', { onclick: () => lx.go('spaces') }, 'SPACES'),
          h('div', { class: 'panel kv' },
            h('span', {}, 'STACK'), h('b', {}, (S.stack || []).length ? '' : '—'),
            ...(S.stack || []).map((n, i) => [h('span', {}, String(i + 1)), h('b', {}, lx.label(S, n))]).flat()))));
  };
})();
