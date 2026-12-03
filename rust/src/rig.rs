//! The rig as looks see it: fixtures, fixture profiles and palettes, so a look's palette references
//! ({group or "fx:101-110": {ip, cp, pr, fp, bp: number}}) play the same as in the Node build (src/rig.js).
//! Patch editing (the Setup screens) is in the Node build only; this build reads the station file's rig,
//! or the edited one in rig.json beside the saved looks.
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct Fixture { pub ch: i64, pub ty: String, pub u: u16, pub addr: i64 }

#[derive(Debug, Clone)]
pub struct Param { pub name: String, pub off: i64, pub bytes: i64, pub cat: i64, pub lsb: Option<i64> }

#[derive(Debug, Clone, Default)]
pub struct FixtureType { pub params: Vec<Param>, pub virtual_intensity: bool }

#[derive(Debug, Clone, Default)]
pub struct Rig {
    pub fixtures: Vec<Fixture>,
    pub types: HashMap<String, FixtureType>,
    pub palettes: Map<String, Value>,
}

fn is_emitter(name: &str) -> bool {
    let n = name.to_lowercase();
    matches!(n.as_str(), "red" | "green" | "blue" | "white" | "amber" | "lime" | "cyan" | "indigo" | "uv" | "mint"
        | "coolwhite" | "cool_white" | "warmwhite" | "warm_white" | "ww" | "cw")
}
fn norm(s: &str) -> String { s.to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect() }
fn n(v: &Value) -> Option<f64> { match v { Value::Number(x) => x.as_f64(), Value::String(s) => s.trim().parse().ok(), _ => None } }

impl FixtureType {
    fn is_virtual(&self) -> bool { self.virtual_intensity || !self.params.iter().any(|p| p.cat == 1) }
    fn intensity(&self) -> Vec<&Param> {
        let own: Vec<&Param> = self.params.iter().filter(|p| p.cat == 1).collect();
        if !own.is_empty() && !self.virtual_intensity { return own; }
        self.params.iter().filter(|p| is_emitter(&p.name)).collect()
    }
}

impl Rig {
    /// Addresses (universe, 0-based) that carry a fixture's colour, focus or other non-intensity parameters.
    /// HTP looks merge intensity only; these stay latest takes precedence.
    pub fn non_intensity(&self) -> std::collections::HashSet<(u16, usize)> {
        let mut set = std::collections::HashSet::new();
        for f in &self.fixtures {
            let Some(t) = self.types.get(&f.ty) else { continue };
            let mine: Vec<i64> = t.intensity().iter().map(|p| p.off).collect();
            for p in &t.params {
                if mine.contains(&p.off) { continue; }
                let mut offs: Vec<i64> = (0..p.bytes.max(1)).map(|k| p.off + k).collect();
                if let Some(l) = p.lsb { offs.push(l); }
                for o in offs { let a = f.addr + o - 1; if (1..=512).contains(&a) { set.insert((f.u, (a - 1) as usize)); } }
            }
        }
        set
    }
    /// From a space's station-file entry (or rig.json's copy of it): fixtures, fixtureTypes, palettes.
    pub fn from_value(v: &Value) -> Rig {
        let fixtures = v.get("fixtures").and_then(|f| f.as_array()).map(|a| a.iter().filter_map(|f| {
            let f = f.as_array()?;
            Some(Fixture { ch: n(f.first()?)? as i64, ty: match f.get(1)? { Value::String(s) => s.clone(), x => x.to_string() }, u: n(f.get(2)?)? as u16, addr: n(f.get(3)?)? as i64 })
        }).collect()).unwrap_or_default();
        let types = v.get("fixtureTypes").and_then(|t| t.as_object()).map(|m| m.iter().map(|(id, t)| {
            let params = t.get("params").and_then(|p| p.as_array()).map(|a| a.iter().filter_map(|p| {
                let p = p.as_array()?;
                Some(Param { name: p.first()?.as_str()?.to_string(), off: n(p.get(1)?)? as i64, bytes: p.get(2).and_then(n).unwrap_or(1.0) as i64,
                    cat: p.get(3).and_then(n).unwrap_or(5.0) as i64, lsb: p.get(4).and_then(n).map(|x| x as i64) })
            }).collect()).unwrap_or_default();
            (id.clone(), FixtureType { params, virtual_intensity: t.get("virtualIntensity").map(|x| x.as_bool().unwrap_or(false)).unwrap_or(false) })
        }).collect()).unwrap_or_default();
        let palettes = v.get("palettes").and_then(|p| p.as_object()).cloned().unwrap_or_default();
        Rig { fixtures, types, palettes }
    }

    /// Fixtures whose light-carrying addresses are in a group (u, channel list).
    pub fn group_fixtures(&self, u: u16, ch: &[u16]) -> Vec<usize> {
        let set: HashSet<i64> = ch.iter().map(|c| *c as i64).collect();
        self.fixtures.iter().enumerate().filter(|(_, f)| f.u == u && self.types.get(&f.ty).map(|t| t.intensity().iter().any(|p| set.contains(&(f.addr + p.off - 1)))).unwrap_or(false)).map(|(i, _)| i).collect()
    }

    fn key_fixtures(&self, key: &str, groups: &HashMap<String, Vec<usize>>) -> Vec<usize> {
        if let Some(list) = key.strip_prefix("fx:") {
            let mut want = HashSet::new();
            for part in list.split([',', ' ']).filter(|s| !s.is_empty()) {
                let (a, b) = part.split_once('-').unwrap_or((part, part));
                let (Ok(a), Ok(b)) = (a.trim().parse::<i64>(), b.trim().trim_start_matches("thru").parse::<i64>()) else { continue };
                if b >= a && b - a <= 5000 { for c in a..=b { want.insert(c); } }
            }
            return self.fixtures.iter().enumerate().filter(|(_, f)| want.contains(&f.ch)).map(|(i, _)| i).collect();
        }
        groups.get(key).cloned().unwrap_or_default()
    }

    /// Write a look's palette references into out (DMX 0-255 floats). Returns whether anything was written.
    pub fn apply_refs(&self, refs: &Value, groups: &HashMap<String, Vec<usize>>, out: &mut BTreeMap<u16, Vec<f32>>) -> bool {
        let Some(refs) = refs.as_object() else { return false };
        let mut any = false;
        for (key, r) in refs {
            let list: Vec<&Value> = ["pr", "ip", "cp", "fp", "bp"].iter().filter_map(|k| {
                let id = match r.get(*k)? { Value::Null => return None, Value::String(s) => s.clone(), x => x.to_string() };
                self.palettes.get(*k)?.get(&id)
            }).collect();
            if list.is_empty() { continue; }
            for i in self.key_fixtures(key, groups) { self.apply(i, &list, out); any = true; }
        }
        any
    }

    fn apply(&self, i: usize, pals: &[&Value], out: &mut BTreeMap<u16, Vec<f32>>) {
        let f = &self.fixtures[i];
        let Some(t) = self.types.get(&f.ty) else { return };
        let mut level: Option<f64> = None;
        let mut by_name: HashMap<String, f64> = HashMap::new();
        for p in pals {
            let ty = p.get("byType").and_then(|b| b.get(&f.ty));
            let fx = p.get("byFixture").and_then(|b| b.get(f.ch.to_string()));
            let mut params: Vec<(String, f64)> = vec![];
            for src in [p.get("all"), ty, fx].into_iter().flatten() {
                if let Some(o) = src.as_object() { for (k, v) in o { if let Some(x) = n(v) { params.push((k.clone(), x)); } } }
            }
            let lv = fx.and_then(|x| x.get("_level")).and_then(n).or_else(|| ty.and_then(|x| x.get("_level")).and_then(n))
                .or_else(|| p.get("all").and_then(|x| x.get("_level")).and_then(n)).or_else(|| p.get("level").and_then(n));
            if lv.is_some() { level = lv; }
            for (k, v) in params { if k != "_level" { by_name.insert(norm(&k), v); } }
        }
        let u = f.u;
        let Some(buf) = out.get_mut(&u) else { return };
        let get = |buf: &Vec<f32>, a: i64| if (1..=512).contains(&a) { buf[a as usize - 1] as f64 / 2.55 } else { 0.0 };
        let put = |buf: &mut Vec<f32>, p: &Param, a: i64, pct: f64| {
            if !(1..=512).contains(&a) { return; }
            let v = pct.clamp(0.0, 100.0);
            if p.bytes == 2 {
                let full = (v / 100.0 * 65535.0).round() as i64;
                buf[a as usize - 1] = (full >> 8) as f32;
                let fa = a + (p.lsb.unwrap_or(p.off + 1) - p.off);
                if (1..=512).contains(&fa) { buf[fa as usize - 1] = (full & 255) as f32; }
            } else { buf[a as usize - 1] = (v * 2.55) as f32; }
        };
        let virt = t.is_virtual();
        let ints = t.intensity();
        if virt {
            let cur = ints.iter().map(|p| get(buf, f.addr + p.off - 1)).fold(0.0, f64::max);
            let colour = ints.iter().any(|p| by_name.contains_key(&norm(&p.name)));
            let l = level.unwrap_or(if colour { if cur > 0.0 { cur } else { 100.0 } } else { cur });
            for p in &ints {
                let a = f.addr + p.off - 1;
                if let Some(g) = by_name.get(&norm(&p.name)) { put(buf, p, a, g * l / 100.0); }
                else if colour { put(buf, p, a, 0.0); }
                else if let Some(lv) = level { let now = get(buf, a); put(buf, p, a, if cur > 0.0 { now * lv / cur } else { lv }); }
            }
        } else if let Some(lv) = level { for p in &ints { put(buf, p, f.addr + p.off - 1, lv); } }
        for p in &t.params {
            if virt && is_emitter(&p.name) { continue; }
            if let Some(v) = by_name.get(&norm(&p.name)) { put(buf, p, f.addr + p.off - 1, *v); }
        }
    }
}
