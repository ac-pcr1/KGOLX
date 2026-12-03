// Studio page: TILES. The main control-room touchscreen. One tap fires.
// Talent tiles bring their set (as the Eos macro did); scenic tiles overlay the set only; effects return to the live look.
// B studios the control room calls on request sit on the right and stay usable while the Studio is on air.
(() => {
  const lx = window.LX, h = lx.h;
  document.head.append(h('style', {}, `
    .tch{padding:12px 14px;display:grid;grid-template-columns:minmax(0,1fr) 270px;gap:14px}
    .tch .rows{display:grid;gap:14px;align-content:start}
    .tch .tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}
    .tch .tile{position:relative;height:86px;display:flex;flex-direction:column;justify-content:space-between;align-items:flex-start;text-align:left;padding:10px;font:700 15px var(--mono);letter-spacing:.04em;background:var(--p2);border-radius:8px}
    .tch .tile small{font:500 10px var(--mono);color:var(--dim);letter-spacing:.08em}
    .tch .tile.live{background:#10291b;border-color:var(--live);box-shadow:inset 0 0 0 2px var(--live)}
    .tch .tile.live small{color:var(--live)}
    .tch .tile.fx{border-color:#3d2a66}
    .tch .tile.fx.live{background:#21153b;border-color:var(--hit);box-shadow:inset 0 0 0 2px var(--hit)}
    .tch .tile.fx.live small{color:var(--hit)}
    .tch .side{display:grid;gap:8px;align-content:start}
    .tch .side .bo{height:56px;font:700 13px var(--mono);letter-spacing:.08em;background:#2a0e0c;border-color:#7a2621;color:#ffb4ae}
    .tch .bs{background:var(--p1);border:1px solid var(--ln);border-radius:8px;padding:10px}
    .tch .bs .sp1{border-top:1px solid var(--ln);padding:7px 0}
    .tch .bs .sp1:first-of-type{border-top:0}
    .tch .bs .n{display:flex;gap:6px;align-items:center;font:600 12px var(--mono);margin-bottom:5px}
    .tch .bs .n .tag{margin-left:auto}
    .tch .bs .bk{display:flex;flex-wrap:wrap;gap:4px}
    .tch .bs .bk button{font:11px var(--mono);padding:7px 8px}
    .tch .bs .bk button.cur{border-color:var(--live);color:var(--live)}
    .tch .tile i.pb{position:absolute;top:6px;right:8px;font:10px var(--mono);font-style:normal;color:var(--warn);opacity:.85}
    .locked .tch .rows .tile,.locked .tch .side .bo{opacity:.5}
  `));
  const tile = (S, name, sub, cls, onclick) => { const pb = lx.pbTag(S, name); return h('button', { class: `tile ${cls}`, onclick }, lx.label(S, name).toUpperCase(), pb ? h('i', { class: 'pb', title: 'Playback priority / intensity merge' }, pb) : null, h('small', {}, sub)); };
  lx.designs.touch = (root) => {
    const S = lx.studio;
    const sec = S.sections || { dayparts: 'TALENT', specials: 'SCENIC' };
    const talent = S.dayparts?.length || S.specials?.length ? (S.dayparts || []) : S.looks.map(l => l.name).filter(n => n !== 'off');
    root.className = S.onAir ? 'locked' : '';
    root.replaceChildren(
      lx.studioBar(S),
      h('div', { class: 'tch' },
        h('div', { class: 'rows' },
          h('div', {}, h('div', { class: 'hd' }, S.dayparts?.length ? sec.dayparts : 'LOOKS', h('span', { class: 'r' }, S.stack ? 'BRINGS ITS SET' : '')),
            h('div', { class: 'tiles' }, talent.map(n => {
              const d = S.stack ? lx.def(S.id, n) : null, then = d?.then?.map(t => lx.label(S, t)).join(' + ');
              return tile(S, n, lx.isLive(S, n) ? 'LIVE' : then ? `+ ${then.toUpperCase()}` : '', lx.isLive(S, n) ? 'live' : '', () => lx.fire(S.id, n));
            }))),
          S.specials?.length ? h('div', {}, h('div', { class: 'hd' }, sec.specials, h('span', { class: 'r' }, 'OVERLAY')),
            h('div', { class: 'tiles' }, S.specials.map(n => tile(S, n, lx.isLive(S, n) ? 'LIVE' : '', lx.isLive(S, n) ? 'live' : '', () => lx.fire(S.id, n))))) : null,
          S.hits?.length ? h('div', {}, h('div', { class: 'hd' }, 'EFFECTS', h('span', { class: 'r' }, 'AUTO-RETURN TO LIVE LOOK')),
            h('div', { class: 'tiles' }, S.hits.map(x => {
              const on = S.chase?.name === x.name;
              return h('button', { class: `tile fx${on ? ' live' : ''}`, onclick: () => on ? lx.stopHit(S.id) : lx.hit(S.id, x.name) },
                x.label.toUpperCase(), h('small', {}, on ? (x.loop ? 'RUNNING · TAP TO STOP' : `${S.chase.remainingSec ?? ''}s · TAP TO STOP`) : x.loop ? 'LOOP' : `${x.runSec}s`));
            }))) : null),
        h('div', { class: 'side' },
          h('div', { class: 'bs' }, h('div', { class: 'hd' }, 'B STUDIOS', h('span', { class: 'r' }, 'ON REQUEST')),
            lx.state.spaces.filter(s => s.id !== S.id).map(Sp => h('div', { class: 'sp1' },
              h('div', { class: 'n' }, Sp.name.toUpperCase(), Sp.onAir ? h('span', { class: 'tag air' }, 'ON AIR') : Sp.look && Sp.look !== 'off' ? h('span', { class: 'tag live' }, 'LIVE') : h('span', { class: 'tag' }, 'OFF')),
              h('div', { class: 'bk' }, Sp.looks.map(l => h('button', { class: Sp.look === l.name ? 'cur' : '', onclick: () => lx.fire(Sp.id, l.name) }, l.label.toUpperCase())))))),
          h('button', { class: 'bo', onclick: () => lx.blackout(S.id) }, 'STUDIO BLACKOUT'))));
  };
})();
