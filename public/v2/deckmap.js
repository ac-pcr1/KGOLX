// Key map for the Elgato Stream Deck Studio (1RU, 32 LCD keys in two rows of 16, one push dial at each end),
// driven by Bitfocus Companion. One map feeds both the Stream Deck monitor page and tools/companion-map.js,
// so the monitor and the Companion page export never drift apart.
// Plain script: sets globalThis.LXDeckMap (browser and Node).
(() => {
  const COLS = 16, ROWS = 2, KEYS = COLS * ROWS;
  const PAGE_KEY = COLS - 1;           // top row, far right: flips between STUDIO and B STUDIOS
  const AIR_KEY = KEYS - 2, BO_KEY = KEYS - 1; // bottom row, far right: AIR, BLACK OUT (always the same place)
  const qs = o => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const studioOf = st => st.spaces.find(s => s.id === st.panel?.studio) || st.spaces[0]; // the station profile's panel.studio
  const label = (S, n) => S.looks.find(l => l.name === n)?.label || n;
  const isLive = (S, n) => S.stack?.length ? S.stack.includes(n) : S.look === n;

  // What each dial walks through. studio: the Studio's talent then scenic looks (or every look on a station
  // without layers). b: every B-studio look, space by space, OFF last. Any space id: that space's looks.
  function dialList(st, dial) {
    const S = studioOf(st);
    if (dial === 'studio') {
      const names = S.dayparts?.length || S.specials?.length ? [...(S.dayparts || []), ...(S.specials || [])] : S.looks.map(l => l.name).filter(n => n !== 'off');
      return names.filter(n => S.looks.some(l => l.name === n)).map(n => ({ space: S.id, look: n, label: label(S, n), live: isLive(S, n) }));
    }
    const spaces = dial === 'b' ? st.spaces.filter(s => s.id !== S.id) : st.spaces.filter(s => s.id === dial);
    return spaces.flatMap(B => [...B.looks.filter(l => l.name !== 'off'), ...B.looks.filter(l => l.name === 'off')]
      .map(l => ({ space: B.id, look: l.name, label: `${B.name} ${l.label}`, live: B.look === l.name && l.name !== 'off' })));
  }
  const DIALS = [
    { id: 'studio', side: 'left', label: 'STUDIO CUE', turn: 'Pick the next Studio look', push: 'Fire it (on-air lockout applies)' },
    { id: 'b', side: 'right', label: 'B STUDIO', turn: 'Pick a B-studio look', push: 'Fire it' },
  ];

  // Pages of 32 keys. Key i sits at row floor(i/16)+1, column i%16+1.
  function deckPages(st, base = 'http://CONTROLLER:8080') {
    const S = studioOf(st);
    const url = (p, o) => `${base}${p}?${qs(o)}`;
    const look = (Sp, n, kind, sub) => ({ kind, label: label(Sp, n), sub, live: Sp.id === S.id ? isLive(Sp, n) : Sp.look === n && n !== 'off',
      act: { op: 'fire', space: Sp.id, look: n }, url: url('/api/fire', { space: Sp.id, look: n }) });
    const talent = (S.dayparts || []).map(n => look(S, n, 't', 'TALENT + SET'));
    const scenic = (S.specials || []).map(n => look(S, n, 's', 'SCENIC'));
    const plain = S.dayparts?.length || S.specials?.length ? [] : S.looks.filter(l => l.name !== 'off').map(l => look(S, l.name, 't', 'LOOK'));
    const fx = (S.hits || []).map(x => ({ kind: 'f', label: x.label, sub: x.loop ? 'EFFECT · LOOP' : `EFFECT · ${x.runSec}s`, fxon: S.chase?.name === x.name,
      act: { op: 'chase', space: S.id, chase: x.name }, url: url('/api/chase', { space: S.id, chase: x.name }) }));
    const air = { kind: 'air', label: S.onAir ? 'ON AIR' : 'AIR', sub: S.onAir ? 'LOCKED' : 'LOCK', air: S.onAir,
      act: { op: 'onair', space: S.id, on: !S.onAir }, url: url('/api/onair', { space: S.id, on: S.onAir ? 0 : 1 }), urlOn: url('/api/onair', { space: S.id, on: 1 }), urlOff: url('/api/onair', { space: S.id, on: 0 }) };
    const bo = { kind: 'bo', label: 'BLACK OUT', sub: 'STUDIO', act: { op: 'blackout', space: S.id }, url: url('/api/fire', { space: S.id, look: 'off' }) };
    const pageKey = to => ({ kind: 'pg', label: to, sub: 'PAGE', act: { op: 'page', to }, url: null, companion: `Companion internal action: set page to ${to}` });

    const out = [];
    // STUDIO: talent across the top row, scenic and effects along the bottom when they fit; otherwise packed in order.
    const fits = talent.length <= COLS - 1 && scenic.length + fx.length <= COLS - 2;
    const fixed = (keys) => { keys[PAGE_KEY] = pageKey('B STUDIOS'); keys[AIR_KEY] = air; keys[BO_KEY] = bo; return keys; };
    if (fits && !plain.length) {
      const k = Array(KEYS).fill(null);
      talent.forEach((x, i) => (k[i] = x));
      [...scenic, ...fx].forEach((x, i) => (k[COLS + i] = x));
      out.push({ name: 'STUDIO', keys: fixed(k) });
    } else {
      const items = [...plain, ...talent, ...scenic, ...fx];
      const free = [...Array(KEYS).keys()].filter(i => i !== PAGE_KEY && i !== AIR_KEY && i !== BO_KEY);
      for (let p = 0; p * free.length < Math.max(items.length, 1); p++) {
        const k = Array(KEYS).fill(null);
        items.slice(p * free.length, (p + 1) * free.length).forEach((x, i) => (k[free[i]] = x));
        out.push({ name: p ? `STUDIO ${p + 1}` : 'STUDIO', keys: fixed(k) });
      }
    }
    // B STUDIOS: every secondary space's looks in order, OFF last for each.
    const b = st.spaces.filter(s => s.id !== S.id).flatMap(B => [...B.looks.filter(l => l.name !== 'off'), ...B.looks.filter(l => l.name === 'off')]
      .map(l => ({ ...look(B, l.name, 'b', B.onAir ? 'ON AIR' : B.name.toUpperCase()), label: l.name === 'off' ? `${B.name} OFF` : `${B.name} ${l.label}` })));
    const freeB = [...Array(KEYS).keys()].filter(i => i !== PAGE_KEY);
    for (let p = 0; p * freeB.length < Math.max(b.length, 1); p++) {
      const k = Array(KEYS).fill(null);
      b.slice(p * freeB.length, (p + 1) * freeB.length).forEach((x, i) => (k[freeB[i]] = x));
      k[PAGE_KEY] = pageKey('STUDIO');
      out.push({ name: p ? `B STUDIOS ${p + 1}` : 'B STUDIOS', keys: k });
    }
    return out;
  }
  const dialUrls = (base = 'http://CONTROLLER:8080') => DIALS.map(d => ({ ...d,
    left: `${base}/api/dial?dial=${d.id}&step=-1`, right: `${base}/api/dial?dial=${d.id}&step=1`,
    pushUrl: `${base}/api/dial/push?dial=${d.id}`, feedback: `${base}/api/companion-dial/${d.id}` }));
  // Turning a dial only moves its pointer (nothing changes on air); pushing fires what it points at.
  // The first turn starts from whatever is live. pos is the caller's stored pointer (or null).
  function dialStep(st, dial, pos, step) {
    const L = dialList(st, dial);
    if (!L.length) return { pos: null, item: null };
    let i = pos;
    if (i == null || i >= L.length) { const live = L.findIndex(x => x.live); i = live >= 0 ? live : step > 0 ? -1 : 0; }
    i = (((i + Math.trunc(step || 0)) % L.length) + L.length) % L.length;
    return { pos: i, item: L[i], count: L.length };
  }
  const dialText = (r) => !r.item ? '-' : `${r.item.label}${r.item.live ? ' · LIVE' : ''}`;
  // Companion feedback: one flat set of variables, so a key lights from what is live on the controller (whoever fired
  // it), not from the last press. <space>__<look> and <space>__fx_<hit> are 1 while that look or hit is live.
  function companionVars(st) {
    const v = {};
    for (const S of st.spaces) {
      const id = S.id;
      v[`${id}_look`] = S.look || '';
      v[`${id}_label`] = S.panic ? 'WORK LIGHT' : S.chase ? `FX ${S.chase.label}` : S.look && S.look !== 'off' ? (S.lookLabel || label(S, S.look)) : 'OFF';
      v[`${id}_live`] = (S.stack?.length ? S.stack : S.look ? [S.look] : []).join('+');
      v[`${id}_onair`] = S.onAir ? 1 : 0;
      v[`${id}_panic`] = S.panic ? 1 : 0;
      v[`${id}_fx`] = S.chase?.name || '';
      v[`${id}_fx_sec`] = S.chase?.remainingSec ?? '';
      for (const l of S.looks) v[`${id}__${l.name}`] = !S.panic && isLive(S, l.name) && l.name !== 'off' ? 1 : 0;
      for (const x of S.hits || []) v[`${id}__fx_${x.name}`] = S.chase?.name === x.name ? 1 : 0;
    }
    return v;
  }
  function tally(st, space, name, kind = 'look') {
    const S = st.spaces.find(s => s.id === space);
    if (!S) return null;
    if (kind === 'fx') return S.chase?.name === name ? 1 : 0;
    if (kind === 'onair') return S.onAir ? 1 : 0;
    if (kind === 'panic') return S.panic ? 1 : 0;
    return !S.panic && name !== 'off' && isLive(S, name) ? 1 : 0;
  }
  globalThis.LXDeckMap = { COLS, ROWS, KEYS, PAGE_KEY, AIR_KEY, BO_KEY, DIALS, dialList, dialStep, dialText, deckPages, dialUrls, studioOf, companionVars, tally };
})();
