#!/usr/bin/env node
// Builds dist/demo.html (the Rundown panel) and dist/demo-<station>-legacy.html (the first panel): self-contained pages and the real engine
// running in the browser (simulated studios, no server, no network). Good for showing people.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const strip = s => s.replace(/^import .*$/gm, '').replace(/^export (class|function|const) /gm, '$1 ');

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
    '// ---- engine.js ----', strip(read('src/engine.js')),
    '// ---- demo-backend.js ----', strip(read('public/demo-backend.js')),
    `window.LX_BACKEND = createDemoBackend(${JSON.stringify(config)});`,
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

// Panel v2 Studio designs: dist/demo-<station>-<design>.html, same in-page engine, the v2 shell and one design.
const DESIGNS = ['rundown', 'deck'];
for (const id of stations) {
  const config = JSON.parse(read(`config/stations/${id}.json`));
  const title = config.panel?.title || config.controller?.name || 'KGOLX';
  for (const d of DESIGNS) {
    const js = [
      strip(read('src/station.js')), strip(read('src/engine.js')), strip(read('public/demo-backend.js')),
      `window.LX_BACKEND = createDemoBackend(${JSON.stringify(config)});`,
      'window.LX_BACKEND.demo = true;',
      read('public/v2/core.js'), read(`public/v2/design-${d}.js`),
    ].join('\n').replace(/<\/script/gi, '<\\/script');
    const out = read(`public/${d}.html`)
      .replace('<link rel="stylesheet" href="v2/core.css">', () => `<style>\n${read('public/v2/core.css')}\n</style>`)
      .replace(/<script src="v2\/core.js"><\/script>\s*<script src="v2\/design-[a-z]+.js"><\/script>/, () => `<script type="module">\n${js}\n</script>`)
      .replace(/<title>[^<]*<\/title>/, `<title>${title} · Studio ${d} (demo)</title>`);
    const ns = [`demo-${id}-${d}.html`, ...(d === 'rundown' ? [`demo-${id}.html`, ...(id === 'kgo' ? ['demo.html'] : [])] : [])];
    for (const n of ns) fs.writeFileSync(path.join(ROOT, 'dist', n), out);
    console.log(`Wrote ${ns.map(n => `dist/${n}`).join(', ')} (${Math.round(out.length / 1024)} KB)`);
  }
}
