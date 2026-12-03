/* Fixture decoder: turns the controller's live DMX into each fixture's intensity and colour, by Eos channel.

   Use it with the WebSocket feed: send {type: "subscribe", patch: true}. The controller answers with one `patch`
   message (each space's fixtures, fixture types and groups) and from then on puts the raw universes in every `levels`
   message. Then:

     const lx = LXFixtures.create(patchMsg);               // once, from the `patch` message
     const st = lx.decode(levelsMsg.universes);          // every `levels` message
     st.main['101']  // -> {intens: 85, red: 100, green: 92.5, blue: 80, cct: ...}  (percent; cct in kelvin; hue 0-360)

   The shape matches the Eos export the 3D viewers' cue player already reads (intens, red, green, blue, white,
   hue, sat, cct), so live levels can go straight into it. Works in the browser (window.LXFixtures, also still
   window.KGOLXFixtures for viewers written before the rename) and in Node (module.exports). Read only: it never sends anything.

   How a fixture is read: its patch row is [channel, type, universe, address, label]; the type lists its parameters as
   [name, offset (1-based), bytes (1 or 2), category]. Intensity is the highest Intens* parameter; a fixture with no
   intensity parameter (RGB, RGBW, cool/warm white) gets the highest of its colour parameters, the way Eos shows a
   virtual intensity, and its colour is scaled so the brightest part is 100. Colour temperature parameters are read
   as 2700 K to 6500 K and cool/warm white mixes as 3200 K to 5600 K unless `ctRange` says otherwise per model. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LXFixtures = root.KGOLXFixtures = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const KEY = [
    [/^intens/i, 'intens'], [/^red$/i, 'red'], [/^green$/i, 'green'], [/^blue$/i, 'blue'], [/^white$/i, 'white'],
    [/^amber$/i, 'amber'], [/^cool_white$/i, 'cw'], [/^warm_white$/i, 'ww'], [/^hue$/i, 'hue'], [/^saturation$/i, 'sat'],
    [/^color_temperature$/i, 'ct'],
  ];
  const keyOf = name => (KEY.find(([re]) => re.test(name)) || [])[1] || null;
  const r1 = v => Math.round(v * 10) / 10;

  function b64bytes(s) {
    if (typeof s !== 'string') return s || null;
    if (typeof atob === 'function') { const b = atob(s), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
    return Uint8Array.from(Buffer.from(s, 'base64'));
  }

  function create(patchMsg, opts = {}) {
    const ctRange = opts.ctRange || {};
    const spaces = {};
    for (const [id, p] of Object.entries((patchMsg && patchMsg.spaces) || {})) {
      const list = [];
      for (const f of p.fixtures || []) {
        const [ch, type, u, addr, label] = f; const t = (p.fixtureTypes || {})[type]; if (!t) continue;
        const slots = [];
        for (const prm of t.params || []) { const k = keyOf(prm[0]); if (k) slots.push({ k, at: addr - 1 + (prm[1] - 1), n: prm[2] === 2 ? 2 : 1 }); }
        if (!slots.length) continue;
        list.push({ ch: String(ch), u: String(u), slots, model: t.model || type, label: label || null, ct: ctRange[t.model] || [2700, 6500] });
      }
      spaces[id] = list;
    }

    function read(a, s) {
      if (!a || s.at < 0 || s.at + s.n > a.length) return 0;
      return s.n === 2 ? (a[s.at] * 256 + a[s.at + 1]) / 65535 : a[s.at] / 255;
    }

    function decode(universes) {
      const bytes = {};
      for (const [u, o] of Object.entries(universes || {})) bytes[u] = b64bytes(o && o.data !== undefined ? o.data : o);
      const out = {};
      for (const [id, list] of Object.entries(spaces)) {
        const sp = out[id] = {};
        for (const f of list) {
          const a = bytes[f.u]; if (!a) continue;
          const v = {}; let intens = null;
          for (const s of f.slots) {
            const x = read(a, s);
            if (s.k === 'intens') intens = Math.max(intens || 0, x);
            else v[s.k] = Math.max(v[s.k] || 0, x);
          }
          const o = {};
          if (v.red != null || v.green != null || v.blue != null) {
            let r = v.red || 0, g = v.green || 0, b = v.blue || 0;
            if (v.amber) { r += v.amber; g += v.amber * 0.75; }
            const m = Math.max(r, g, b, v.white || 0);
            if (intens == null) intens = Math.min(1, m);
            if (m > 0) { o.red = r1(r / m * 100); o.green = r1(g / m * 100); o.blue = r1(b / m * 100); if (v.white) o.white = r1(v.white / m * 100); }
          } else if (v.cw != null || v.ww != null) {
            const cw = v.cw || 0, ww = v.ww || 0;
            if (intens == null) intens = Math.max(cw, ww);
            if (cw + ww > 0) o.cct = Math.round(3200 + 2400 * cw / (cw + ww));
          } else if (v.white != null && intens == null) intens = v.white;
          if (v.hue != null) o.hue = r1(v.hue * 360);
          if (v.sat != null) o.sat = r1(v.sat * 100);
          if (v.ct != null) o.cct = Math.round(f.ct[0] + (f.ct[1] - f.ct[0]) * v.ct);
          o.intens = r1((intens || 0) * 100);
          sp[f.ch] = o;
        }
      }
      return out;
    }

    // Channels and labels per space, for matching against a model's own fixture list.
    const channels = () => Object.fromEntries(Object.entries(spaces).map(([id, l]) => [id, l.map(f => ({ ch: f.ch, label: f.label, model: f.model }))]));
    return { decode, channels, spaces: Object.keys(spaces) };
  }

  return { create, keyOf };
});
