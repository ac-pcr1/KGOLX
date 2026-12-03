// Where each station's files live. Every station keeps everything of its own in one folder, so a station that
// forks this repo changes only its own folder and the core code stays the same as upstream:
//
//   stations/<id>/station.json   the station profile: product name and branding, spaces, universes, patch,
//                                looks, hits, triggers, RossTalk and closure maps, tally, panel tabs, sACN
//   stations/<id>/brand/         logo and any other branding the profile names
//   stations/<id>/eos.map.json   how its Eos show imports (if it has one)
//   stations/<id>/fixtures/      fixture profiles only this station uses (optional; config/fixtures is shared)
//   stations/<id>/data/          saved looks, Setup edits, state and the event log (made at run time, not in git)
//   stations/default             one line: the station a copy runs when no --station or LX_STATION is given
//
// Older checkouts kept station files in config/stations/<id>.json and saved data in data/<id>/. Both still load.
import fs from 'node:fs';
import path from 'node:path';

const ID = /^[a-z0-9_-]+$/i;
const exists = p => { try { fs.accessSync(p); return true; } catch { return false; } };

export function stationIds(root) {
  const ids = new Set();
  try { for (const d of fs.readdirSync(path.join(root, 'stations'))) if (ID.test(d) && exists(path.join(root, 'stations', d, 'station.json'))) ids.add(d); } catch {}
  try { for (const f of fs.readdirSync(path.join(root, 'config/stations'))) if (f.endsWith('.json')) ids.add(f.slice(0, -5)); } catch {}
  return [...ids].sort();
}

// The station to run: --station, then LX_STATION, then stations/default, then the only station there is.
export function defaultStation(root, env = process.env) {
  if (env.LX_STATION) return env.LX_STATION;
  try { const id = fs.readFileSync(path.join(root, 'stations/default'), 'utf8').trim(); if (ID.test(id)) return id; } catch {}
  const ids = stationIds(root);
  return ids.length === 1 ? ids[0] : null;
}

export function stationDir(root, id) { return path.join(root, 'stations', String(id).toLowerCase()); }

export function stationFile(root, id) {
  const now = path.join(stationDir(root, id), 'station.json');
  const old = path.join(root, 'config/stations', `${String(id).toLowerCase()}.json`);
  return exists(now) || !exists(old) ? now : old;
}

// Saved state for a station. A copy that already saved into data/<id>/ keeps using it until that folder is moved.
export function dataDirFor(root, id) {
  const now = path.join(stationDir(root, id), 'data');
  const old = path.join(root, 'data', String(id).toLowerCase());
  return exists(now) || !exists(old) ? now : old;
}

// A file the profile names (the logo), kept inside the station's own folder.
export function brandFile(baseDir, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) return null;
  const p = path.resolve(baseDir, rel);
  if (!p.startsWith(path.resolve(baseDir) + path.sep)) return null;
  if (!/\.(svg|png|jpe?g|webp)$/i.test(p) || !exists(p)) return null;
  return p;
}

// Every station (or just one) with its profile, for the build tools: [{ id, file, dir, config }].
export function loadStations(root, want = null) {
  return stationIds(root).filter(id => !want || id === want).map(id => {
    const file = stationFile(root, id);
    return { id, file, dir: stationDir(root, id), config: JSON.parse(fs.readFileSync(file, 'utf8')) };
  });
}

// The logo as a data: URL, for pages that carry everything inside them (the demo).
export function logoDataUrl(dir, config) {
  const f = brandFile(dir, config.product?.logo);
  if (!f) return null;
  const type = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[path.extname(f).toLowerCase()];
  return `data:${type};base64,${fs.readFileSync(f).toString('base64')}`;
}
