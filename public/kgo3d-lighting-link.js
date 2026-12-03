/* KGO 3D: lighting link. Lights the virtual studios from the lighting controller's live WebSocket feed.

   Load it after a viewer's own script, the same way as lib/control-room.js (a <script src="../lib/kgo3d-lighting-link.js">
   after the viewer). It does nothing until it is linked: press the "Lighting" button, or open the viewer with
   ?lx=ws://CONTROLLER:8080/ws (the address is remembered on this device). Nothing on the public site connects by itself.

   What it drives:
   - Roof deck viewer: the Set A / Set B studio fixtures (STUDIO spot lights) follow the controller's Rooftop space.
     While linked, the viewer's own sun-based studio level is replaced by the controller's level; unlink to get it back.
   - Studio 1 (900 Front): the news set glows by the Main Studio looks (fixtures, practicals, cyc colour, wash on the
     set surfaces, colour temperature), the green screen cyc by the Green Screen space, and the FlashCam desk by FlashCam 1.
     That viewer has no real studio lights, so this is emissive glow, not light falling on the set.
   - Anything else: window.KGOLighting.on(levels => ...) gives every message, to map in your own code.
   - Any station: the feed is the same for every station profile. A rule whose space the station doesn't have is
     skipped (a KFSN feed has no rooftop, so the roof deck keeps its own sun-based level). For a station's own
     viewer, set window.KGO_LX_MAP before this loads; the feed's hello names the station (hello.station.id).

   Read only: it never sends commands to the controller. */
(function () {
  if (window.KGOLighting) return;
  const LS = 'kgo3d.lx.url';
  const store = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) {} } };

  // Which controller space and group drives which scene node. Override with window.KGO_LX_MAP before this loads.
  const MAP = window.KGO_LX_MAP || {
    roof: { space: 'rooftop', group: 'key', gain: 1.0 }, // STUDIO fixtures: intensity = base * key level (1.0 = 100%)
    studio1: [
      { node: 'SET_fixtures', space: 'main', mode: 'glow', level: 'master', color: 'cct', gain: 1.2 },
      { node: 'SET_curve_downlights', space: 'main', mode: 'glow', level: 'practicals', color: 'cct', gain: 1.0 },
      { node: 'SET_portrait_glow', space: 'main', mode: 'glow', level: 'practicals', color: 'cct', gain: 0.9 },
      { node: 'SET_walls', space: 'main', mode: 'tint', color: 'cyc', gain: 0.55 },
      { node: /^SET_(floor|blue_floor|anchor_platform|desk_|wx_desk_|itable_|traffic_|chairs|stool)/, space: 'main', mode: 'wash', level: 'key', color: 'cct', gain: 0.35 },
      { node: 'SET_greenscreen', space: 'greenscreen', mode: 'glow', level: 'backing', color: '#30d158', gain: 0.8 },
      { node: 'FlashCam_desk', space: 'flashcam1', mode: 'wash', level: 'master', color: '#fff2e0', gain: 0.5 },
    ],
  };

  const L = { url: null, ws: null, linked: false, connected: false, levels: null, hello: null, listeners: [], retry: 0, applied: 0 };

  // ---- colour helpers ----
  function kelvinRGB(k) { // Tanner Helland's approximation, 0..1
    const t = k / 100; let r, g, b;
    if (t <= 66) { r = 255; g = 99.4708025861 * Math.log(t) - 161.1195681661; b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307; }
    else { r = 329.698727446 * Math.pow(t - 60, -0.1332047592); g = 288.1221695283 * Math.pow(t - 60, -0.0755148492); b = 255; }
    const c = v => Math.max(0, Math.min(255, v)) / 255;
    return [c(r), c(g), c(b)];
  }
  const hexRGB = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  function colorFor(spec, sp) {
    if (spec === 'cct') return kelvinRGB(sp.cct || 5600);
    if (spec === 'cyc') { const g = sp.groups || {}; return [(g.cycR || 0) / 100, (g.cycG || 0) / 100, (g.cycB || 0) / 100]; }
    if (typeof spec === 'string' && spec[0] === '#') return hexRGB(spec);
    return [1, 1, 1];
  }

  // ---- roof deck viewer (globals STUDIO and LIGHT from its own script) ----
  function roofAdapter() {
    let ok = false;
    try { ok = typeof STUDIO !== 'undefined' && typeof LIGHT !== 'undefined' && LIGHT && 'tgt' in LIGHT; } catch (e) { ok = false; }
    if (!ok) return null;
    // LIGHT.tgt is what the viewer eases toward (about 1.5 s, like a dimmer fade). While linked we answer with the controller's level.
    let own = LIGHT.tgt, ctl = null;
    const desc = Object.getOwnPropertyDescriptor(LIGHT, 'tgt');
    if (!desc || !desc.get) {
      Object.defineProperty(LIGHT, 'tgt', { configurable: true, enumerable: true, get() { return L.linked && ctl != null ? ctl : own; }, set(v) { own = v; } });
    }
    return {
      id: 'roof',
      apply(levels) {
        const sp = levels[MAP.roof.space];
        const lv = sp && (MAP.roof.group ? (sp.groups || {})[MAP.roof.group] : sp.master);
        ctl = sp ? (sp.work ? 1 : (lv || 0) / 100 * (MAP.roof.gain || 1)) : null;
        if (sp) LIGHT.on = sp.master > 0.5 || !!sp.work;
      },
      release() { ctl = null; },
      describe() { let n = 0; try { n = STUDIO.length; } catch (e) {} return `Roof deck: ${n} studio fixtures follow ${MAP.roof.space}`; },
    };
  }

  // ---- Studio 1 (900 Front): scene offered on window.__crSources (control-room contract) ----
  function studio1Adapter() {
    const src = (window.__crSources || []).find(s => s && s.id === 'studio1' && s.scene);
    if (!src) return null;
    const scene = src.scene;
    const targets = []; // {rule, mesh, mat, orig}
    for (const rule of MAP.studio1) {
      const roots = [];
      scene.traverse(o => { if (o.name && (rule.node instanceof RegExp ? rule.node.test(o.name) : o.name === rule.node)) roots.push(o); });
      for (const root of roots) root.traverse(m => {
        if (!m.isMesh || m.userData.__lx) return;
        m.userData.__lx = true;
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        const clones = mats.map(mat => { const c = mat.clone(); return c; });
        m.material = Array.isArray(m.material) ? clones : clones[0];
        for (const c of clones) if (c.emissive) targets.push({ rule, mat: c, orig: { e: c.emissive.clone(), i: c.emissiveIntensity ?? 1 }, base: c.color ? [c.color.r, c.color.g, c.color.b] : [1, 1, 1] });
      });
    }
    const counts = {};
    targets.forEach(t => { const k = String(t.rule.node); counts[k] = (counts[k] || 0) + 1; });
    return {
      id: 'studio1',
      apply(levels) {
        for (const t of targets) {
          const sp = levels[t.rule.space];
          if (!sp) continue;
          const lv = sp.work ? 100 : t.rule.level === 'master' || !t.rule.level ? sp.master : (sp.groups || {})[t.rule.level] || 0;
          const col = colorFor(t.rule.color, sp);
          if (t.rule.mode === 'tint') {
            const m = Math.max(...col);
            t.mat.emissive.setRGB(col[0], col[1], col[2]);
            t.mat.emissiveIntensity = (sp.master > 0.5 ? m : 0) * t.rule.gain;
          } else if (t.rule.mode === 'wash') {
            t.mat.emissive.setRGB(t.base[0] * col[0], t.base[1] * col[1], t.base[2] * col[2]);
            t.mat.emissiveIntensity = lv / 100 * t.rule.gain;
          } else {
            t.mat.emissive.setRGB(col[0], col[1], col[2]);
            t.mat.emissiveIntensity = lv / 100 * t.rule.gain;
          }
        }
        if (window.__req) window.__req();
      },
      release() {
        for (const t of targets) { t.mat.emissive.copy(t.orig.e); t.mat.emissiveIntensity = t.orig.i; }
        if (window.__req) window.__req();
      },
      describe() { return `Studio 1: ${targets.length} set materials (${Object.entries(counts).map(([k, n]) => `${k.replace(/^\/|\/$/g, '')} ${n}`).join(', ')})`; },
    };
  }

  let adapters = [];
  function findAdapters() {
    const found = [roofAdapter(), studio1Adapter()].filter(Boolean);
    for (const a of found) if (!adapters.some(x => x.id === a.id)) adapters.push(a);
  }

  // ---- connection ----
  function connect(url) {
    disconnect(true);
    L.url = url; L.linked = true; store.set(LS, url);
    findAdapters();
    open();
    paint();
  }
  function open() {
    if (!L.linked) return;
    let ws;
    try { ws = new WebSocket(L.url); } catch (e) { L.err = e.message; paint(); return; }
    L.ws = ws;
    ws.onopen = () => { L.connected = true; L.retry = 0; L.err = null; ws.send(JSON.stringify({ type: 'hello', client: 'KGO 3D' + (document.title ? ' · ' + document.title.slice(0, 24) : '') })); paint(); };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.type === 'hello') L.hello = m;
      if (m.type === 'levels') {
        L.levels = m.spaces;
        if (!adapters.length) findAdapters();
        for (const a of adapters) { try { a.apply(m.spaces); } catch (err) { L.err = err.message; } }
        L.applied++;
      }
      for (const f of L.listeners) { try { f(m); } catch (err) {} }
      if (m.type !== 'levels' || L.applied % 20 === 1) paint();
    };
    ws.onclose = () => {
      L.connected = false; L.ws = null; paint();
      if (L.linked) setTimeout(open, Math.min(10000, 1000 * 2 ** L.retry++)); // keep trying; the lights hold their last state
    };
    ws.onerror = () => { L.err = 'Cannot reach the controller'; };
  }
  function disconnect(quiet) {
    L.linked = false;
    if (L.ws) { try { L.ws.close(); } catch (e) {} L.ws = null; }
    L.connected = false;
    for (const a of adapters) { try { a.release(); } catch (e) {} }
    if (!quiet) { store.set(LS, null); paint(); }
  }

  // ---- small UI: a button and a status line, styled like the control-room button ----
  let btn = null, tip = null;
  function ui() {
    if (btn || !document.body) return;
    const st = document.createElement('style');
    st.textContent = `#lxBtn{position:fixed;z-index:9;right:calc(10px + env(safe-area-inset-right,0px));bottom:calc(10px + env(safe-area-inset-bottom,0px));background:rgba(14,16,20,.86);color:#e8eaed;border:1px solid #3a3f47;border-radius:8px;padding:7px 11px;font:600 13px system-ui,sans-serif;cursor:pointer;display:flex;align-items:center;gap:6px}
#lxBtn i{width:8px;height:8px;border-radius:50%;background:#666;display:inline-block}#lxBtn.on i{background:#2ec27e}#lxBtn.wait i{background:#f4a261}
#lxTip{position:fixed;z-index:9;right:10px;bottom:52px;max-width:340px;background:rgba(14,16,20,.92);color:#cfd3da;border:1px solid #3a3f47;border-radius:8px;padding:8px 10px;font:12px system-ui,sans-serif;display:none}
body.crOn #lxBtn,body.crOn #lxTip{display:none!important}`;
    document.head.appendChild(st);
    btn = document.createElement('button'); btn.id = 'lxBtn'; btn.title = 'Light the virtual studio from the lighting controller';
    tip = document.createElement('div'); tip.id = 'lxTip';
    btn.onclick = () => {
      if (L.linked) { disconnect(); return; }
      const url = prompt('Lighting controller feed address', store.get(LS) || 'ws://localhost:8080/ws');
      if (url && /^wss?:\/\//.test(url.trim())) connect(url.trim());
    };
    btn.onmouseenter = () => { if (L.linked) tip.style.display = 'block'; };
    btn.onmouseleave = () => { tip.style.display = 'none'; };
    document.body.append(btn, tip);
    paint();
  }
  function paint() {
    if (!btn) return;
    btn.className = L.linked ? (L.connected ? 'on' : 'wait') : '';
    btn.innerHTML = `<i></i> Lighting${L.linked ? (L.connected ? ': live' : ': connecting') : ''}`;
    const lines = [L.url ? `Feed: ${L.url}` : 'Not linked'];
    if (L.hello) lines.push(`${L.hello.controller || 'Controller'}${L.hello.station?.name ? `, ${L.hello.station.name}` : ''} (${L.hello.role})`);
    adapters.forEach(a => lines.push(a.describe()));
    if (!adapters.length) lines.push('Nothing in this viewer to light yet');
    if (L.err) lines.push(`Note: ${L.err}`);
    lines.push('Tap the button to unlink.');
    tip.textContent = ''; lines.forEach(t => { const d = document.createElement('div'); d.textContent = t; tip.appendChild(d); });
  }

  window.KGOLighting = {
    connect, disconnect: () => disconnect(),
    on(f) { L.listeners.push(f); },
    get state() { return { linked: L.linked, connected: L.connected, url: L.url, adapters: adapters.map(a => a.describe()), levels: L.levels }; },
    kelvinRGB,
  };

  function start() {
    ui();
    const q = new URLSearchParams(location.search).get('lx');
    const url = q || store.get(LS);
    // viewers build their scenes after load; wait a moment so the adapters can find what they need
    if (url && /^wss?:\/\//.test(url)) setTimeout(() => connect(url), 600);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
