// Fixture profiles that aren't in a station's Eos export, offered on the Patch screen: the shared library
// (config/fixtures/*.json) and any a station keeps for itself (stations/<id>/fixtures/*.json).
// A file with "status": "unconfirmed" marks every profile in it UNCONFIRMED until checked on a real fixture.
// Profiles whose channel layout isn't known ("patchable": false, or no footprint or params) are left out.
import fs from 'node:fs';
import path from 'node:path';

export function loadProfileLibrary(dir, label = 'config/fixtures') {
  const out = {};
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort(); } catch { return out; }
  for (const f of files) {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { console.warn(`Fixture profiles ${f}: ${e.message}`); continue; }
    for (const [id, t] of Object.entries(doc.types || {})) {
      if (t.patchable === false || !(t.footprint > 0) || !Array.isArray(t.params)) continue;
      out[id] = { model: t.model || id, footprint: t.footprint, params: t.params, ...(t.virtualIntensity ? { virtualIntensity: true } : {}), ...(t.cct ? { cct: t.cct } : {}),
        ...(doc.status === 'unconfirmed' || t.unconfirmed ? { unconfirmed: true } : {}), source: `${label}/${f}`, ...(t._note ? { note: t._note } : {}) };
    }
  }
  return out;
}
