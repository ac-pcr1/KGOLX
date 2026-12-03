#!/usr/bin/env node
// Builds dist/demo.html (the Studio control page) and dist/demo-<station>-legacy.html (the first panel): self-contained pages and the real engine
// running in the browser (simulated studios, no server, no network). Good for showing people.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const strip = s => s.replace(/^import .*$/gm, '').replace(/^export (class|function|const) /gm, '$1 ');
// The fixture profile library (config/fixtures), as the controller loads it, for the demo's Patch screen.
const { loadProfileLibrary } = await import('../src/profiles.js');
const library = loadProfileLibrary(path.join(ROOT, 'config/fixtures'));

// One page per station file: dist/demo-<station>.html, and dist/demo.html for KGO.
// node tools/build-demo.js            builds every station in config/stations
// node tools/build-demo.js kfsn       builds just that one
const want = process.argv[2];
const stations = fs.readdirSync(path.join(ROOT, 'config/stations')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(id => !want || id === want);
if (!stations.length) { console.error(`No station file ${want}`); process.exit(2); }
fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
for (const id of stations) {
  const config = JSON.parse(read(`config/stations/${id}.json`));
  const html = read('public/legacy.html');
  const js = [
    '// ---- station.js ----', strip(read('src/station.js')),
    '// ---- rig.js ----', strip(read('src/rig.js')),
    '// ---- engine.js ----', strip(read('src/engine.js')),
    '// ---- demo-backend.js ----', strip(read('public/demo-backend.js')),
    `window.LX_BACKEND = createDemoBackend(${JSON.stringify(config)}, ${JSON.stringify(library)});`,
    'window.LX_BACKEND.demo = true;',
    '// ---- app.js ----', read('public/app.js'),
  ].join('\n');
  const title = config.panel?.title || config.controller?.name || 'KGOLX';
  const out = html
    .replace('<link rel="stylesheet" href="panel.css">', () => `<style>\n${read('public/panel.css')}\n</style>`)
    .replace('<script type="module" src="app.js"></script>', () => `<script type="module">\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>`)
    .replace('<title>KGOLX · Director Panel</title>', `<title>${title} · Director Panel (demo)</title>`)
    .replace('<b id="brand">KGOLX</b>', `<b id="brand">${title}</b>`);
  const names = [`demo-${id}-legacy.html`];
  for (const n of names) fs.writeFileSync(path.join(ROOT, 'dist', n), out);
  console.log(`Wrote ${names.map(n => `dist/${n}`).join(' and ')} (${Math.round(out.length / 1024)} KB)`);
}

// Panel v2: dist/demo-<station>.html is the Studio control page (TILES view, with the RUNDOWN and STREAM DECK views
// one tap away). The other files open the same page on one view or on an Edit Levels layout, for side-by-side looks.
const V2 = ['v2/deckmap.js', 'v2/core.js', 'v2/setup.js', 'v2/design-touch.js', 'v2/design-rundown.js', 'v2/design-deck.js'];
const VARIANTS = [
  ['', '', 'Studio'],
  ['-rundown', ' data-view="rundown"', 'Studio, rundown view'],
  ['-deck', ' data-view="deck"', 'Studio, Stream Deck view'],
  // Edit and Setup are programmer screens: these pages open in programmer mode (the demo needs no key).
  ['-edit-a', ' data-start="edit" data-edit="faders" data-mode="programmer"', 'Edit Levels A, faders'],
  ['-edit-b', ' data-start="edit" data-edit="rows" data-mode="programmer"', 'Edit Levels B, rows'],
  ['-edit-c', ' data-start="edit" data-edit="grid" data-mode="programmer"', 'Edit Levels C, grid'],
  ['-setup', ' data-start="patch" data-mode="programmer"', 'Setup (programmer)'],
];
for (const id of stations) {
  const config = JSON.parse(read(`config/stations/${id}.json`));
  const title = config.panel?.title || config.controller?.name || 'KGOLX';
  const js = [
    read('public/v2/deckmap.js'),
    strip(read('src/station.js')), strip(read('src/rig.js')), strip(read('src/engine.js')), strip(read('public/demo-backend.js')),
    `window.LX_BACKEND = createDemoBackend(${JSON.stringify(config)}, ${JSON.stringify(library)});`,
    'window.LX_BACKEND.demo = true;',
    ...V2.slice(1).map(f => read(`public/${f}`)),
  ].join('\n').replace(/<\/script/gi, '<\\/script');
  for (const [suffix, attrs, what] of VARIANTS) {
    const out = read('public/index.html')
      .replace('<link rel="stylesheet" href="v2/core.css">', () => `<style>\n${read('public/v2/core.css')}\n</style>`)
      .replace(/(<script src="v2\/[a-z-]+\.js"><\/script>\s*)+/, () => `<script type="module">\n${js}\n</script>\n`)
      .replace('<body>', `<body${attrs}>`)
      .replace(/<title>[^<]*<\/title>/, `<title>${title} · ${what} (demo)</title>`);
    const ns = [`demo-${id}${suffix}.html`, ...(suffix === '' && id === 'kgo' ? ['demo.html'] : [])];
    for (const n of ns) fs.writeFileSync(path.join(ROOT, 'dist', n), out);
    console.log(`Wrote ${ns.map(n => `dist/${n}`).join(', ')} (${Math.round(out.length / 1024)} KB)`);
  }
}
