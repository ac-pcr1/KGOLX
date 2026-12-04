// Studio view: STREAM DECK MONITOR. For the PC and monitor beside the Stream Deck Studio (1RU, two rows of
// 16 LCD keys, a push dial at each end) the operator punches through Companion. Shows what is live and
// mirrors the deck: keys and dials come from deckmap.js, the same map tools/companion-map.js exports.
// Keys and dials are clickable too. Each key's Companion URL is in its tooltip.
(() => {
  const lx = window.LX, h = lx.h, M = globalThis.LXDeckMap;
  document.head.append(h('style', {}, `
    .dk{padding:12px 14px;display:grid;gap:14px}
    .dk .now{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,3fr);gap:14px}
    .dk .big{background:var(--p1);border:1px solid var(--ln);border-radius:8px;padding:12px 14px}
    .dk .big .v{font:700 30px/1.1 var(--mono);letter-spacing:.02em;margin-top:6px}
    .dk .big .s{font:12px var(--mono);color:var(--dim);margin-top:6px}
    .dk .bl{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px;margin-top:6px}
    .dk .bl div{background:var(--p2);border:1px solid var(--ln);border-radius:6px;padding:6px 8px;font:11px var(--mono)}
    .dk .bl div b{display:block;font-size:13px;margin-top:2px}
    .dk .bl div.on{border-color:var(--live)} .dk .bl div.on b{color:var(--live)}
    .dk .bl div.air{border-color:var(--air)}
    .dk .pages{display:flex;gap:4px;align-items:center}
    .dk .pages button{font:600 12px var(--mono);padding:6px 12px}
    .dk .pages button.sel{border-color:var(--sel)}
    .dk .unit{overflow-x:auto}
    .dk .rack{min-width:1180px;display:grid;grid-template-columns:120px minmax(0,1fr) 120px;gap:14px;align-items:center;background:#07090b;border:1px solid #232a32;border-radius:10px;padding:12px 14px;box-shadow:inset 0 1px 0 #1a2027}
    .dk .keys{display:grid;grid-template-columns:repeat(16,minmax(0,1fr));gap:7px}
    .dk .key{aspect-ratio:1;border-radius:7px;background:#111418;border:1px solid #2a323b;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:3px;font:700 10.5px/1.1 var(--mono);overflow-wrap:anywhere;overflow:hidden}
    .dk .key small{font:500 7.5px var(--mono);color:var(--mut);margin-top:4px;letter-spacing:.06em}
    .dk .key.t{background:#14202c} .dk .key.s{background:#1b1a10} .dk .key.f{background:#1a1428} .dk .key.b{background:#101b1f} .dk .key.pg{background:#1c2229;color:#9cc8ff}
    .dk .key.live{background:#0f3a20;border-color:var(--live);box-shadow:inset 0 0 0 2px var(--live)}
    .dk .key.live small{color:#bff5d4}
    .dk .key.fxon{background:#2a1850;border-color:var(--hit);box-shadow:inset 0 0 0 2px var(--hit)}
    .dk .key.air{background:#3a0f0c;border-color:#7a2621;color:#ffb4ae}
    .dk .key.air.on{background:var(--air);border-color:var(--air);color:#fff}
    .dk .key.bo{background:#2a0e0c;border-color:#7a2621;color:#ffb4ae}
    .dk .key.empty{background:transparent;border-style:dashed;border-color:#1d242b;cursor:default}
    .dk .dial{display:grid;justify-items:center;gap:5px;font:10px var(--mono);color:var(--dim);text-align:center}
    .dk .dial .knob{width:74px;height:74px;border-radius:50%;padding:0;background:radial-gradient(circle at 50% 40%,#2a323b,#12161a 70%);border:3px solid var(--sel);box-shadow:0 0 0 3px #0b0d10,0 0 12px #2d8cff55;font:700 10px var(--mono);color:var(--tx)}
    .dk .dial.b .knob{border-color:#4fb3c9;box-shadow:0 0 0 3px #0b0d10,0 0 12px #4fb3c955}
    .dk .dial .nm{font:600 10px var(--mono);letter-spacing:.1em;color:var(--tx)}
    .dk .dial .ptr{min-height:26px;color:var(--next);font:600 10.5px/1.2 var(--mono)}
    .dk .dial .turn{display:flex;gap:4px} .dk .dial .turn button{padding:3px 10px;font:12px var(--mono)}
    .dk .legend{display:flex;gap:18px;flex-wrap:wrap;font:11px var(--mono);color:var(--mut)}
    .dk .legend b{color:var(--dim);font-weight:600}
    @media(max-width:800px){.dk .now{grid-template-columns:1fr}}
    .locked .dk .key.t,.locked .dk .key.s,.locked .dk .key.f,.locked .dk .key.bo,.locked .dk .dial.studio .knob{opacity:.55}
  `));
  let page = 0, tick = 0;
  const ptr = {};
  async function refreshDials() {
    for (const d of M.DIALS) { try { const t = await lx.backend.call('GET', `/api/companion-dial/${d.id}`); ptr[d.id] = typeof t === 'string' ? t : '-'; } catch { ptr[d.id] = '-'; } }
    lx.render();
  }
  async function turn(id, step) { const t = await lx.backend.call('GET', `/api/dial?dial=${id}&step=${step}`); ptr[id] = typeof t === 'string' ? t : ptr[id]; lx.render(); }
  async function push(id) {
    let r = await lx.backend.call('GET', `/api/dial/push?dial=${id}`);
    if (r && r.refused === 'on-air lockout' && await lx.confirm(r.message)) r = await lx.backend.call('GET', `/api/dial/push?dial=${id}&override=1`);
    else if (r && r.ok === false) lx.toast(r.message || 'REFUSED', true);
    refreshDials();
  }
  setInterval(() => { if (lx.page === 'studio' && lx.view === 'deck' && lx.state) refreshDials(); }, 1500);
  const run = (k, P) => {
    const a = k.act;
    if (a.op === 'fire') return lx.fire(a.space, a.look);
    if (a.op === 'chase') return k.fxon ? lx.stopHit(a.space) : lx.hit(a.space, a.chase);
    if (a.op === 'onair') return lx.onAir(a.space, a.on);
    if (a.op === 'blackout') return lx.blackout(a.space);
    if (a.op === 'page') { const i = P.findIndex(p => p.name === a.to); if (i >= 0) { page = i; lx.render(); } }
  };
  const dial = d => h('div', { class: `dial ${d.id}` },
    h('div', { class: 'nm' }, d.label),
    h('button', { class: 'knob', title: `Push: ${d.push}`, onclick: () => push(d.id), onwheel: e => { e.preventDefault(); turn(d.id, e.deltaY > 0 ? 1 : -1); } }, 'PUSH'),
    h('div', { class: 'turn' }, h('button', { title: 'Turn left', onclick: () => turn(d.id, -1) }, '◀'), h('button', { title: 'Turn right', onclick: () => turn(d.id, 1) }, '▶')),
    h('div', { class: 'ptr' }, (ptr[d.id] ?? '…').toUpperCase()));
  lx.designs.deck = (root) => {
    const S = lx.studio;
    if (!tick++) refreshDials();
    const P = M.deckPages(lx.state); if (page >= P.length) page = 0;
    const keys = P[page].keys;
    const [dl, dr] = M.DIALS;
    root.className = S.onAir ? 'locked' : '';
    root.replaceChildren(
      lx.studioBar(S),
      h('div', { class: 'dk' },
        h('div', { class: 'now' },
          h('div', { class: 'big' }, h('div', { class: 'hd' }, 'STUDIO LIVE', S.onAir ? h('span', { class: 'tag air' }, 'ON AIR') : null),
            h('div', { class: 'v' }, S.look && S.look !== 'off' ? (S.lookLabel || lx.label(S, S.look)).toUpperCase() : 'BLACKOUT'),
            h('div', { class: 's' }, S.fading ? `FADING ${Math.round((S.fadeProgress ?? 1) * 100)}%` : 'COMPLETE', S.chase ? ` · FX ${S.chase.label.toUpperCase()}` : '')),
          h('div', { class: 'big' }, h('div', { class: 'hd' }, 'B STUDIOS'),
            h('div', { class: 'bl' }, lx.state.spaces.filter(s => s.id !== S.id).map(Sp => {
              const on = Sp.look && Sp.look !== 'off';
              return h('div', { class: (on ? 'on' : '') + (Sp.onAir ? ' air' : '') }, Sp.name.toUpperCase(), h('b', {}, on ? lx.label(Sp, Sp.look).toUpperCase() : 'OFF'));
            })))),
        h('div', { class: 'pages' }, P.map((p, i) => h('button', { class: i === page ? 'sel' : '', onclick: () => { page = i; lx.render(); } }, p.name)),
          h('span', { class: 'mut m', style: { fontSize: '11px', marginLeft: '8px' } }, 'STREAM DECK STUDIO · 1RU · 2 × 16 KEYS · DIAL EACH END')),
        h('div', { class: 'unit' }, h('div', { class: 'rack' },
          dial(dl),
          h('div', { class: 'keys' }, keys.map((k, i) => {
            if (!k) return h('div', { class: 'key empty', title: `Row ${Math.floor(i / M.COLS) + 1}, key ${i % M.COLS + 1}: free` });
            return h('button', { class: `key ${k.kind}${k.live ? ' live' : ''}${k.fxon ? ' fxon' : ''}${k.air ? ' on' : ''}`, title: k.url || k.companion, onclick: () => run(k, P) },
              k.label.toUpperCase(), h('small', {}, k.live ? 'LIVE' : k.sub));
          })),
          dial(dr))),
        h('div', { class: 'legend' },
          h('span', {}, h('b', {}, 'LEFT DIAL '), 'turn picks the next Studio look, push fires it (on-air lockout applies)'),
          h('span', {}, h('b', {}, 'RIGHT DIAL '), 'turn picks a B-studio look, push fires it'),
          h('span', {}, h('b', {}, 'TOP RIGHT KEY '), 'flips STUDIO / B STUDIOS'))));
  };
})();
