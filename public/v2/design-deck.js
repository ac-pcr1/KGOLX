// Studio design: STREAM DECK MONITOR. For the PC and monitor beside a Stream Deck: shows what is live and
// mirrors the Stream Deck XL key layout (8 x 4 per page) the operator punches on the deck through Companion.
// Keys are clickable too. Each key's Companion URL is in its tooltip.
(() => {
  const lx = window.LX, h = lx.h;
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
    .dk .pages{display:flex;gap:4px}
    .dk .pages button{font:600 12px var(--mono);padding:6px 12px}
    .dk .pages button.sel{border-color:var(--sel)}
    .dk .keys{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:10px;max-width:1100px}
    .dk .key{aspect-ratio:1;border-radius:10px;background:#111418;border:1px solid #2a323b;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:6px;font:700 13px/1.15 var(--mono);overflow-wrap:anywhere}
    .dk .key small{font:500 9px var(--mono);color:var(--mut);margin-top:5px;letter-spacing:.08em}
    .dk .key.t{background:#14202c} .dk .key.s{background:#1b1a10} .dk .key.f{background:#1a1428} .dk .key.b{background:#101b1f}
    .dk .key.live{background:#0f3a20;border-color:var(--live);box-shadow:inset 0 0 0 2px var(--live)}
    .dk .key.live small{color:#bff5d4}
    .dk .key.fxon{background:#2a1850;border-color:var(--hit);box-shadow:inset 0 0 0 2px var(--hit)}
    .dk .key.air{background:var(--air);border-color:var(--air);color:#fff}
    .dk .key.bo{background:#2a0e0c;border-color:#7a2621;color:#ffb4ae}
    .dk .key.empty{background:transparent;border-style:dashed;border-color:#1d242b;cursor:default}
    @media(max-width:800px){.dk .now{grid-template-columns:1fr}.dk .keys{gap:6px}.dk .key{font-size:11px}}
    .locked .dk .key:not(.air){opacity:.55}
  `));
  let page = 0;
  const url = (p, q) => `http://CONTROLLER:8080${p}?${new URLSearchParams(q)}`;
  function pages() {
    const S = lx.studio, out = [];
    const k = [];
    for (const n of S.dayparts || []) k.push({ kind: 't', label: lx.label(S, n), sub: 'TALENT', live: lx.isLive(S, n), fire: () => lx.fire(S.id, n), u: url('/api/fire', { space: S.id, look: n }) });
    for (const n of S.specials || []) k.push({ kind: 's', label: lx.label(S, n), sub: 'SCENIC', live: lx.isLive(S, n), fire: () => lx.fire(S.id, n), u: url('/api/fire', { space: S.id, look: n }) });
    for (const x of S.hits || []) { const on = S.chase?.name === x.name; k.push({ kind: 'f', label: x.label, sub: on ? (x.loop ? 'RUNNING' : `${S.chase.remainingSec ?? ''}s`) : 'EFFECT', fxon: on, fire: () => on ? lx.stopHit(S.id) : lx.hit(S.id, x.name), u: url('/api/chase', { space: S.id, chase: x.name }) }); }
    k.push({ kind: 'air', label: S.onAir ? 'ON AIR' : 'AIR', sub: S.onAir ? 'LOCKED' : 'LOCK', air: S.onAir, fire: () => lx.onAir(S.id, !S.onAir), u: url('/api/onair', { space: S.id, on: S.onAir ? 0 : 1 }) });
    k.push({ kind: 'bo', label: 'BLACK OUT', sub: 'STUDIO', fire: () => lx.blackout(S.id), u: url('/api/fire', { space: S.id, look: 'off' }) });
    for (let i = 0; i < k.length; i += 32) out.push({ name: out.length ? `STUDIO ${out.length + 1}` : 'STUDIO', keys: k.slice(i, i + 32) });
    const b = [];
    for (const Sp of lx.state.spaces.filter(s => s.id !== S.id)) for (const l of Sp.looks)
      b.push({ kind: 'b', label: l.name === 'off' ? `${Sp.name} OFF` : `${Sp.name} ${l.label}`, sub: Sp.onAir ? 'ON AIR' : 'B STUDIO', live: Sp.look === l.name && l.name !== 'off', fire: () => lx.fire(Sp.id, l.name), u: url('/api/fire', { space: Sp.id, look: l.name }) });
    for (let i = 0; i < b.length; i += 32) out.push({ name: b.length > 32 ? `B STUDIOS ${i / 32 + 1}` : 'B STUDIOS', keys: b.slice(i, i + 32) });
    return out;
  }
  lx.studioDesign = (root) => {
    const S = lx.studio;
    const P = pages(); if (page >= P.length) page = 0;
    const keys = P[page].keys;
    root.className = S.onAir ? 'locked' : '';
    root.replaceChildren(
      lx.studioBar(S, { noAir: false }),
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
          h('span', { class: 'mut m', style: { fontSize: '11px', alignSelf: 'center', marginLeft: '8px' } }, 'STREAM DECK XL · 8 × 4')),
        h('div', { class: 'keys' }, Array.from({ length: 32 }, (_, i) => {
          const k = keys[i];
          if (!k) return h('div', { class: 'key empty' });
          return h('button', { class: `key ${k.kind}${k.live ? ' live' : ''}${k.fxon ? ' fxon' : ''}${k.air ? ' air' : ''}`, title: k.u, onclick: k.fire },
            k.label.toUpperCase(), h('small', {}, k.live ? 'LIVE' : k.sub));
        }))));
  };
})();
