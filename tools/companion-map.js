#!/usr/bin/env node
// Writes the Bitfocus Companion button map for the Stream Deck Studio (1RU: two rows of 16 keys, a push dial at
// each end) from the same key map the Stream Deck monitor page draws (public/v2/deckmap.js), so the two match.
//   node tools/companion-map.js [station] [--base=http://10.0.0.20:8080]
// Output: dist/companion-<station>.json (pages, keys, dials) and dist/companion-<station>.md (a table to build from).
// Every key is a Generic HTTP "GET" action; dials use rotate-left / rotate-right / push actions, and their text
// comes from /api/companion-dial/<dial>. It is a map to build the Companion page from, not a Companion import file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.js';
import '../public/v2/deckmap.js';

const M = globalThis.LXDeckMap;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const base = (args.find(a => a.startsWith('--base=')) || '--base=http://CONTROLLER:8080').slice(7).replace(/\/$/, '');
const want = args.find(a => !a.startsWith('--'));
const stations = fs.readdirSync(path.join(ROOT, 'config/stations')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(id => !want || id === want);
fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
for (const id of stations) {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, `config/stations/${id}.json`), 'utf8'));
  const st = new Engine(config, {}).state();
  const pages = M.deckPages(st, base).map((p, n) => ({ page: n + 1, name: p.name,
    keys: p.keys.map((k, i) => k && { row: Math.floor(i / M.COLS) + 1, column: i % M.COLS + 1, label: k.label.toUpperCase(), kind: k.kind, action: k.url ? { type: 'http-get', url: k.url } : { type: 'page', to: k.act.to },
      ...(k.kind === 'air' ? { note: 'Toggle: on press GET urlOn when off, urlOff when on (feedback from /api/companion/<space>)', urlOn: k.urlOn, urlOff: k.urlOff } : {}),
      ...(k.kind === 'f' ? { stop: `${base}/api/chase/stop?space=${k.act.space}` } : {}),
      feedback: k.act.space ? `${base}/api/companion/${k.act.space}` : null }).filter(Boolean) }));
  pages.forEach(p => p.keys.filter(k => k.action.type === 'page').forEach(k => (k.action.page = pages.find(x => x.name === k.action.to)?.page)));
  const dials = M.dialUrls(base).map(d => ({ dial: d.side, id: d.id, label: d.label, turn: d.turn, push: d.push, rotateLeft: d.left, rotateRight: d.right, pushUrl: d.pushUrl, text: d.feedback }));
  const doc = { device: 'Elgato Stream Deck Studio (1RU, 2 x 16 keys, 2 push dials)', station: st.station, controller: base, pages, dials };
  fs.writeFileSync(path.join(ROOT, 'dist', `companion-${id}.json`), JSON.stringify(doc, null, 2));
  const md = [`# Companion map: ${st.station.name}`, '', `Stream Deck Studio, 1RU: two rows of 16 keys, a push dial at each end. Controller: \`${base}\`.`,
    'Each key is a Generic HTTP GET. Text feedback for a space: `/api/companion/<space>`.', '',
    '## Dials', '', '| Dial | Turn | Push | Rotate left | Rotate right | Push URL | Text |', '|---|---|---|---|---|---|---|',
    ...dials.map(d => `| ${d.dial}: ${d.label} | ${d.turn} | ${d.push} | \`${d.rotateLeft}\` | \`${d.rotateRight}\` | \`${d.pushUrl}\` | \`${d.text}\` |`),
    ...pages.flatMap(p => ['', `## Page ${p.page}: ${p.name}`, '', '| Row | Key | Label | Action |', '|---|---|---|---|',
      ...p.keys.map(k => `| ${k.row} | ${k.column} | ${k.label} | ${k.action.type === 'page' ? `Companion: go to page ${k.action.page} (${k.action.to})` : `GET \`${k.action.url}\``}${k.urlOn ? ` (toggle: \`${k.urlOn}\` / \`${k.urlOff}\`)` : ''}${k.stop ? ` (stop: \`${k.stop}\`)` : ''} |`)])].join('\n') + '\n';
  fs.writeFileSync(path.join(ROOT, 'dist', `companion-${id}.md`), md);
  console.log(`Wrote dist/companion-${id}.json and .md: ${pages.length} pages, ${pages.reduce((n, p) => n + p.keys.length, 0)} keys, 2 dials`);
}
