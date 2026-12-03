//! The edits a programmer makes on the Setup screens: patch, groups and palettes, the same as editRig in
//! src/rig.js, with the same checks and the same messages. Works on a space's rig as JSON:
//!   {fixtures: [[channel, typeId, universe, address, label?]], fixtureTypes, groups, palettes}
//! and on the fixture profile library (config/fixtures and the station's own fixtures folder).
use crate::util::{js_round, num};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

/// Palette kinds, as src/rig.js PALETTE_KINDS (fp and bp only for rigs with moving lights).
pub fn palette_kinds() -> Value {
    json!({
        "ip": {"label": "Intensity", "short": "IP"},
        "cp": {"label": "Colour", "short": "CP"},
        "pr": {"label": "Preset", "short": "PR"},
        "fp": {"label": "Focus", "short": "FP", "movingLights": true},
        "bp": {"label": "Beam", "short": "BP", "movingLights": true},
    })
}
fn short(kind: &str) -> Option<&'static str> {
    match kind { "ip" => Some("IP"), "cp" => Some("CP"), "pr" => Some("PR"), "fp" => Some("FP"), "bp" => Some("BP"), _ => None }
}

// ---------- JavaScript's Number() and String(), so checks and messages match the Node build ----------
pub fn jn(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => if *b { 1.0 } else { 0.0 },
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => { let t = s.trim(); if t.is_empty() { 0.0 } else { t.parse::<f64>().unwrap_or(f64::NAN) } }
        Some(Value::Array(a)) => match a.len() { 0 => 0.0, 1 => jn(a.first()), _ => f64::NAN },
        Some(Value::Object(_)) => f64::NAN,
    }
}
pub fn js_str(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => num_str(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { js_str(Some(x)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}
fn num_str(x: f64) -> String { if x.is_nan() { "NaN".into() } else { match num(x) { Value::Number(n) => n.to_string(), v => v.to_string() } } }
fn truthy(v: Option<&Value>) -> bool { v.map(crate::util::truthy).unwrap_or(false) }
fn present(v: Option<&Value>) -> Option<&Value> { v.filter(|x| !x.is_null()) }
fn is_int(x: f64) -> bool { x.is_finite() && x.fract() == 0.0 }
fn jval(x: f64) -> Value { if x.is_nan() { Value::Null } else { num(x) } }
fn slice(s: &str, n: usize) -> String { s.chars().take(n).collect() }

fn is_emitter(name: &str) -> bool {
    matches!(name.to_lowercase().as_str(), "red" | "green" | "blue" | "white" | "amber" | "lime" | "cyan" | "indigo" | "uv" | "mint"
        | "coolwhite" | "cool_white" | "warmwhite" | "warm_white" | "ww" | "cw")
}

// ---------- fixtures and profiles ----------
fn fch(f: &Value) -> f64 { jn(f.get(0)) }
fn fty(f: &Value) -> String { js_str(f.get(1)) }
fn fu(f: &Value) -> f64 { jn(f.get(2)) }
fn faddr(f: &Value) -> f64 { jn(f.get(3)) }
fn label(f: &Value) -> String {
    let l = f.get(4).filter(|x| truthy(Some(x))).map(|x| format!(" {}", js_str(Some(x)))).unwrap_or_default();
    format!("{}{}", js_str(f.get(0)), l)
}
fn params(t: Option<&Value>) -> Vec<&Value> { t.and_then(|t| t.get("params")).and_then(|p| p.as_array()).map(|a| a.iter().collect()).unwrap_or_default() }
fn pname(p: &Value) -> String { js_str(p.get(0)) }
fn intensity_params(t: Option<&Value>) -> Vec<&Value> {
    let ps = params(t);
    let own: Vec<&Value> = ps.iter().copied().filter(|p| jn(p.get(3)) == 1.0).collect();
    if !own.is_empty() && !truthy(t.and_then(|t| t.get("virtualIntensity"))) { return own; }
    ps.into_iter().filter(|p| is_emitter(&pname(p))).collect()
}
/// The addresses (1-512 on the fixture's universe) that carry a fixture's light: what a group holds for it.
pub fn intensity_addrs(f: &Value, t: Option<&Value>) -> Vec<i64> {
    intensity_params(t).iter().map(|p| (faddr(f) + jn(p.get(1)) - 1.0) as i64).collect()
}
fn footprint(t: Option<&Value>) -> i64 {
    let n = jn(t.and_then(|t| t.get("footprint")));
    if n.is_nan() || n == 0.0 { 1 } else { (n as i64).max(1) }
}
pub fn footprint_addrs(f: &Value, t: Option<&Value>) -> Vec<i64> { (0..footprint(t)).map(|i| faddr(f) as i64 + i).collect() }

/// "1-3,6" (or an array) -> [1, 2, 3, 6]
pub fn expand(ch: Option<&Value>) -> Vec<i64> {
    match ch {
        None | Some(Value::Null) => vec![],
        Some(Value::String(s)) if s.is_empty() => vec![],
        Some(Value::Array(a)) => a.iter().map(|x| jn(Some(x)) as i64).collect(),
        Some(v) => js_str(Some(v)).split(',').filter(|p| !p.is_empty()).flat_map(|p| {
            let (a, b) = p.split_once('-').unwrap_or((p, ""));
            let a = jn(Some(&json!(a)));
            let b = if b.is_empty() { a } else { jn(Some(&json!(b))) };
            let (a, b) = (a as i64, if b == 0.0 || b.is_nan() { a as i64 } else { b as i64 });
            (a..=b).collect::<Vec<_>>()
        }).collect(),
    }
}
/// [1, 2, 3, 6] -> "1-3,6"
pub fn spec(list: &[i64]) -> String {
    let mut a: Vec<i64> = list.to_vec();
    a.sort(); a.dedup();
    let mut out = vec![];
    let mut i = 0;
    while i < a.len() {
        let mut j = i;
        while j + 1 < a.len() && a[j + 1] == a[j] + 1 { j += 1; }
        out.push(if j > i { format!("{}-{}", a[i], a[j]) } else { a[i].to_string() });
        i = j + 1;
    }
    out.join(",")
}
/// "101-110, 205" -> fixture channel numbers (no 512 limit)
pub fn parse_list(v: Option<&Value>) -> Result<Vec<i64>, String> {
    match v {
        Some(Value::Array(a)) => { let mut out = vec![]; for x in a { out.extend(parse_list(Some(x))?); } Ok(out) }
        Some(Value::Number(n)) => Ok(vec![n.as_f64().unwrap_or(0.0) as i64]),
        _ => {
            let text = match v { None | Some(Value::Null) => String::new(), x => js_str(x) };
            let mut out = vec![];
            for part in text.split(|c: char| c == ',' || c.is_whitespace()).filter(|s| !s.is_empty()) {
                let bad = || format!("Not a channel list: {}", part);
                let (a, b) = match part.split_once('-') {
                    Some((a, b)) => { let b = b.strip_prefix("thru").or_else(|| b.strip_prefix("THRU")).or_else(|| b.strip_prefix("Thru")).unwrap_or(b); (a, Some(b)) }
                    None => (part, None),
                };
                let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
                if !digits(a) || b.map(|b| !digits(b)).unwrap_or(false) { return Err(bad()); }
                let a: i64 = a.parse().map_err(|_| bad())?;
                let b: i64 = match b { Some(b) => b.parse().map_err(|_| bad())?, None => a };
                if b < a || b - a > 5000 { return Err(format!("Bad range: {}", part)); }
                out.extend(a..=b);
            }
            Ok(out)
        }
    }
}
pub fn slug_name(s: &str) -> String {
    let lower = s.to_lowercase();
    let mut out = String::new();
    let mut gap = false;
    for c in lower.trim().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() { if gap { out.push('_'); gap = false; } out.push(c); } else { gap = true; }
    }
    // a gap only writes "_" before the next kept character, so there are none at either end
    slice(&out, 40)
}
fn rig_name_ok(s: &str) -> bool { (1..=40).contains(&s.chars().count()) && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') }

/// Every fixture whose light-carrying addresses are in the group (any one of them).
pub fn group_fixtures(rig: &Value, u: Option<&Value>, ch: &[i64]) -> Vec<Value> {
    let set: HashSet<i64> = ch.iter().copied().collect();
    let u = jn(u);
    rig["fixtures"].as_array().map(|a| a.iter().filter(|f| fu(f) == u && intensity_addrs(f, rig["fixtureTypes"].get(fty(f))).iter().any(|x| set.contains(x))).cloned().collect()).unwrap_or_default()
}

// ---------- what uses a fixture, group or palette (for the confirm dialogs) ----------
fn look_label(name: &str, def: &Value) -> Value { def.get("label").filter(|l| truthy(Some(l))).cloned().unwrap_or_else(|| json!(name)) }
pub fn fixture_usage(rig: &Value, ch: f64, looks: &Map<String, Value>) -> Value {
    let Some(f) = rig["fixtures"].as_array().and_then(|a| a.iter().find(|f| fch(f) == ch)) else { return json!({"groups": [], "looks": []}) };
    let t = rig["fixtureTypes"].get(fty(f));
    let (mine, all) = (intensity_addrs(f, t), footprint_addrs(f, t));
    let groups: Vec<String> = rig["groups"].as_object().map(|g| g.iter().filter(|(_, d)| jn(d.get("u")) == fu(f) && expand(d.get("ch")).iter().any(|a| mine.contains(a))).map(|(n, _)| n.clone()).collect()).unwrap_or_default();
    let keys: HashSet<String> = all.iter().map(|a| format!("{}/{}", js_str(f.get(2)), a)).collect();
    let mut used = vec![];
    for (name, def) in looks {
        let mut why = vec![];
        if def.get("channels").and_then(|c| c.as_object()).map(|c| c.iter().any(|(k, v)| keys.contains(k) && jn(Some(v)) > 0.0)).unwrap_or(false) { why.push("levels".to_string()); }
        let gs: Vec<&String> = groups.iter().filter(|g| present(def.get("groups").and_then(|x| x.get(g.as_str()))).is_some()).collect();
        if !gs.is_empty() { why.push(format!("group {}", gs.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", "))); }
        if !why.is_empty() { used.push(json!({"look": name, "label": look_label(name, def), "why": why.join("; ")})); }
    }
    json!({"groups": groups, "looks": used})
}
pub fn group_usage(rig: &Value, name: &str, looks: &Map<String, Value>, locked: &Map<String, Value>) -> Value {
    let mut used = vec![];
    for (n, def) in looks {
        let mut why = vec![];
        if present(def.get("groups").and_then(|g| g.get(name))).is_some() { why.push("level"); }
        if truthy(def.get("palettes").and_then(|p| p.get(name))) { why.push("palette"); }
        if !why.is_empty() { used.push(json!({"look": n, "label": look_label(n, def), "why": why.join(", ")})); }
    }
    let g = rig["groups"].get(name);
    let fx: Vec<Value> = group_fixtures(rig, g.and_then(|g| g.get("u")), &expand(g.and_then(|g| g.get("ch")))).iter().map(|f| f[0].clone()).collect();
    let mut out = json!({"looks": used, "fixtures": fx});
    if let Some(l) = locked.get(name).filter(|l| truthy(Some(l))) { out["locked"] = l.clone(); }
    out
}
pub fn palette_usage(kind: &str, id: &str, looks: &Map<String, Value>) -> Value {
    let used: Vec<Value> = looks.iter().filter(|(_, def)| def.get("palettes").and_then(|p| p.as_object()).map(|p| p.values().any(|r| js_str(r.get(kind)) == id)).unwrap_or(false))
        .map(|(n, def)| json!({"look": n, "label": look_label(n, def)})).collect();
    json!({"looks": used})
}
fn merge(mut a: Value, b: Value) -> Value {
    if let (Some(ao), Value::Object(bo)) = (a.as_object_mut(), b) { for (k, v) in bo { ao.insert(k, v); } }
    a
}

// ---------- editing ----------
pub struct EditOpts<'a> {
    /// extra profiles {typeId: {..., unconfirmed}} (config/fixtures and the station's fixtures folder)
    pub library: &'a Map<String, Value>,
    /// the other spaces' fixtures [{space, fixtures, fixtureTypes}], so two spaces can't patch over each other
    pub others: &'a [Value],
    /// the current version of every look in the space {name: def}
    pub looks: &'a Map<String, Value>,
    /// groups the space's own settings depend on {group: why}
    pub locked: &'a Map<String, Value>,
}

/// rig: {fixtures, fixtureTypes, groups, palettes}, changed in place. Errors are the messages the panel shows.
pub fn edit_rig(rig: &mut Value, action: &str, a: &Value, o: &EditOpts) -> Result<Value, String> {
    for k in ["fixtures", "fixtureTypes", "groups", "palettes"] {
        let want_array = k == "fixtures";
        if rig.get(k).map(|v| if want_array { !v.is_array() } else { !v.is_object() }).unwrap_or(true) { rig[k] = if want_array { json!([]) } else { json!({}) }; }
    }
    match action {
        "addFixture" => add_fixture(rig, a, o),
        "editFixture" => edit_fixture(rig, a, o),
        "deleteFixture" => {
            let f = find_fx(rig, a.get("channel"))?;
            let use_ = fixture_usage(rig, fch(&f), o.looks);
            if truthy(a.get("check")) { return Ok(merge(json!({"ok": true, "check": true, "fixture": label(&f)}), use_)); }
            let t = type_of(rig, o, &fty(&f));
            let mine: HashSet<i64> = intensity_addrs(&f, t.as_ref()).into_iter().collect();
            for name in use_["groups"].as_array().cloned().unwrap_or_default() {
                let name = name.as_str().unwrap_or("");
                let keep: Vec<i64> = expand(rig["groups"][name].get("ch")).into_iter().filter(|x| !mine.contains(x)).collect();
                let u = rig["groups"][name]["u"].clone();
                set_group(rig, name, u, &keep);
            }
            let ch = fch(&f);
            if let Some(fx) = rig["fixtures"].as_array_mut() { if let Some(i) = fx.iter().position(|x| fch(x) == ch) { fx.remove(i); } }
            let key = js_str(f.get(0));
            if let Some(pals) = rig["palettes"].as_object_mut() {
                for kind in pals.values_mut() { if let Some(k) = kind.as_object_mut() { for p in k.values_mut() { if let Some(b) = p.get_mut("byFixture").and_then(|b| b.as_object_mut()) { b.remove(&key); } } } }
            }
            Ok(merge(merge(json!({"ok": true, "deleted": f[0]}), use_), json!({"message": format!("Channel {} deleted from the patch", label(&f))})))
        }
        "createGroup" => {
            let lab_src = [a.get("label"), a.get("name")].into_iter().flatten().find(|v| truthy(Some(v)));
            let lab = slice(js_str(lab_src).trim(), 60);
            let lab = if lab_src.is_none() { String::new() } else { lab };
            let name = if truthy(a.get("name")) { js_str(a.get("name")) } else { slug_name(&lab) };
            if !rig_name_ok(&name) { return Err("Give the group a name".into()); }
            if rig["groups"].get(&name).is_some() { return Err(format!("There is already a group called {}", name)); }
            let u = jn(a.get("universe"));
            let shown = if lab.is_empty() { name.clone() } else { lab.clone() };
            rig["groups"][&name] = json!({"u": if u.is_nan() || u == 0.0 { Value::Null } else { num(u) }, "ch": "", "label": shown});
            if let Some(ch) = present(a.get("channels")) {
                if !js_str(Some(ch)).trim().is_empty() {
                    if let Err(e) = edit_rig(rig, "assign", &json!({"group": name, "channels": ch}), o) {
                        if let Some(g) = rig["groups"].as_object_mut() { g.remove(&name); }
                        return Err(e);
                    }
                }
            }
            Ok(json!({"ok": true, "group": name, "message": format!("Group {} created", shown)}))
        }
        "editGroup" => {
            let gname = js_str(a.get("group"));
            if rig["groups"].get(&gname).is_none() { return Err(format!("No group {}", gname)); }
            if let Some(l) = present(a.get("label")) {
                let l = slice(js_str(Some(l)).trim(), 60);
                rig["groups"][&gname]["label"] = json!(if l.is_empty() { gname.clone() } else { l });
            }
            Ok(json!({"ok": true, "message": format!("Group renamed to {}", js_str(rig["groups"][&gname].get("label")))}))
        }
        "deleteGroup" => {
            let gname = js_str(a.get("group"));
            let Some(g) = rig["groups"].get(&gname).cloned() else { return Err(format!("No group {}", gname)) };
            let use_ = group_usage(rig, &gname, o.looks, o.locked);
            let shown = g.get("label").filter(|l| truthy(Some(l))).map(|l| js_str(Some(l))).unwrap_or_else(|| gname.clone());
            if truthy(a.get("check")) { return Ok(merge(json!({"ok": true, "check": true, "group": shown}), use_)); }
            if let Some(l) = use_.get("locked") { return Err(js_str(Some(l))); }
            if let Some(gs) = rig["groups"].as_object_mut() { gs.remove(&gname); }
            Ok(merge(merge(json!({"ok": true}), use_), json!({"message": format!("Group {} deleted", shown)})))
        }
        "assign" | "unassign" => assign(rig, action == "assign", a, o),
        "savePalette" => save_palette(rig, a),
        "deletePalette" => {
            let (kind, id) = (js_str(a.get("kind")), js_str(a.get("id")));
            let Some(p) = rig["palettes"].get(&kind).and_then(|k| k.get(&id)).cloned() else { return Err(format!("No {} {}", kind, id)) };
            let use_ = palette_usage(&kind, &id, o.looks);
            let sh = short(&kind).map(String::from).unwrap_or_else(|| kind.clone());
            if truthy(a.get("check")) { return Ok(merge(json!({"ok": true, "check": true, "palette": format!("{} {} {}", sh, id, js_str(p.get("label")))}), use_)); }
            if let Some(k) = rig["palettes"].get_mut(&kind).and_then(|k| k.as_object_mut()) { k.remove(&id); }
            Ok(merge(merge(json!({"ok": true}), use_), json!({"message": format!("{} {} deleted", sh, id)})))
        }
        other => Err(format!("Unknown rig edit: {}", other)),
    }
}

fn type_of(rig: &Value, o: &EditOpts, id: &str) -> Option<Value> { rig["fixtureTypes"].get(id).cloned().or_else(|| o.library.get(id).cloned()) }
fn find_fx(rig: &Value, ch: Option<&Value>) -> Result<Value, String> {
    let c = jn(ch);
    rig["fixtures"].as_array().and_then(|a| a.iter().find(|f| fch(f) == c)).cloned().ok_or_else(|| format!("No fixture on channel {}", js_str(ch)))
}
fn set_group(rig: &mut Value, name: &str, u: Value, addrs: &[i64]) {
    let g = &mut rig["groups"][name];
    g["u"] = u;
    g["ch"] = json!(spec(addrs));
}
fn use_type(rig: &mut Value, o: &EditOpts, id: &str) {
    if rig["fixtureTypes"].get(id).is_some() { return; }
    let Some(t) = o.library.get(id).and_then(|t| t.as_object()) else { return };
    let mut out = Map::new();
    for (k, v) in t { if !matches!(k.as_str(), "unconfirmed" | "source" | "note") { out.insert(k.clone(), v.clone()); } }
    if truthy(t.get("unconfirmed")) { out.insert("unconfirmed".into(), json!(true)); }
    rig["fixtureTypes"][id] = Value::Object(out);
}

/// What else uses these addresses on this universe: this space's patch (but skip_ch) and the other spaces'.
fn overlap(rig: &Value, o: &EditOpts, u: f64, addrs: &[i64], skip_ch: Option<f64>) -> Vec<String> {
    let mut hit = vec![];
    let mut check = |list: Option<&Value>, types: Option<&Value>, wh: Option<String>| {
        for g in list.and_then(|l| l.as_array()).map(|a| a.as_slice()).unwrap_or(&[]) {
            if wh.is_none() && skip_ch.is_some() && Some(fch(g)) == skip_ch { continue; }
            if fu(g) != u { continue; }
            let t = types.and_then(|t| t.get(fty(g))).cloned().or_else(|| o.library.get(&fty(g)).cloned());
            let fa = footprint_addrs(g, t.as_ref());
            if fa.iter().any(|x| addrs.contains(x)) {
                hit.push(format!("{}{} ({}-{})", wh.as_ref().map(|w| format!("{} ", w)).unwrap_or_default(), label(g), fa[0], fa[fa.len() - 1]));
            }
        }
    };
    check(rig.get("fixtures"), rig.get("fixtureTypes"), None);
    for x in o.others { check(x.get("fixtures"), x.get("fixtureTypes"), Some(js_str(x.get("space")))); }
    hit
}
fn check_place(rig: &Value, o: &EditOpts, f: &Value, t: Option<&Value>, skip_ch: Option<f64>) -> Result<(), String> {
    let Some(t) = t else { return Err(format!("Unknown profile {}", fty(f))) };
    let fp = jn(t.get("footprint"));
    if t.get("patchable") == Some(&json!(false)) || fp.is_nan() || fp == 0.0 {
        let model = t.get("model").filter(|m| truthy(Some(m))).map(|m| js_str(Some(m))).unwrap_or_else(|| fty(f));
        return Err(format!("{} can't be patched yet: its channel layout isn't known", model));
    }
    let (u, addr) = (fu(f), faddr(f));
    if !is_int(u) || u < 1.0 || u > 63999.0 { return Err("Universe is 1 to 63999".into()); }
    if !is_int(addr) || addr < 1.0 { return Err("Address is 1 to 512".into()); }
    if addr + fp - 1.0 > 512.0 {
        return Err(format!("{} takes {} addresses, so it doesn't fit at {} (last address 512)", js_str(t.get("model")), js_str(t.get("footprint")), num_str(addr)));
    }
    let hit = overlap(rig, o, u, &footprint_addrs(f, Some(t)), skip_ch);
    if !hit.is_empty() {
        return Err(format!("Addresses {}/{}-{} are already used by {}{}", num_str(u), num_str(addr), num_str(addr + fp - 1.0),
            hit.iter().take(4).cloned().collect::<Vec<_>>().join(", "), if hit.len() > 4 { "…" } else { "" }));
    }
    Ok(())
}

fn add_fixture(rig: &mut Value, a: &Value, o: &EditOpts) -> Result<Value, String> {
    let addresses = a.get("addresses").and_then(|v| v.as_array()).cloned();
    let ch = jn(a.get("channel"));
    let u = jn(a.get("universe"));
    let addr = jn(present(a.get("address")).or_else(|| a.get("addresses").and_then(|x| x.get(0))));
    let cnt = jn(a.get("count"));
    let count = (if cnt.is_nan() || cnt == 0.0 { addresses.as_ref().map(|x| x.len() as f64).unwrap_or(1.0) } else { cnt }).min(100.0).max(1.0);
    if !is_int(ch) || !(1.0..=99999.0).contains(&ch) { return Err("Channel is 1 to 99999".into()); }
    let ty = js_str(a.get("type"));
    let Some(t) = type_of(rig, o, &ty) else { return Err("Pick a profile (mode)".into()) };
    let fp = { let x = jn(t.get("footprint")); if x.is_nan() || x == 0.0 { 1.0 } else { x } };
    let st = jn(a.get("step"));
    let step = (if st.is_nan() || st == 0.0 { fp } else { st }).max(fp);
    let before = rig["fixtures"].clone();
    let mut made: Vec<Value> = vec![];
    let res = (|| -> Result<(), String> {
        for i in 0..count as i64 {
            let c = ch + i as f64;
            if let Some(x) = rig["fixtures"].as_array().and_then(|l| l.iter().find(|f| fch(f) == c)) {
                return Err(format!("Channel {} is already patched ({})", num_str(c), label(x)));
            }
            let at = match &addresses { Some(list) => jn(list.get(i as usize)), None => addr + i as f64 * step };
            if !is_int(at) || !(1.0..=512.0).contains(&at) { return Err(format!("Address for channel {} must be 1 to 512", num_str(c))); }
            let mut f = vec![num(c), json!(ty), jval(u), num(at)];
            if truthy(a.get("label")) {
                let l = js_str(a.get("label"));
                f.push(json!(if count > 1.0 { format!("{} {}", slice(&l, 54), i + 1) } else { slice(&l, 60) }));
            }
            let f = Value::Array(f);
            check_place(rig, o, &f, Some(&t), None)?;
            rig["fixtures"].as_array_mut().unwrap().push(f.clone());
            made.push(f);
        }
        Ok(())
    })();
    if let Err(e) = res { rig["fixtures"] = before; return Err(e); }
    use_type(rig, o, &ty);
    if let Some(fx) = rig["fixtures"].as_array_mut() { fx.sort_by(|x, y| fch(x).partial_cmp(&fch(y)).unwrap_or(std::cmp::Ordering::Equal)); }
    if truthy(a.get("group")) {
        for f in &made { edit_rig(rig, "assign", &json!({"group": a["group"], "channels": [f[0]]}), o)?; }
    }
    let what = if made.len() == 1 { format!("channel {}", js_str(made[0].get(0))) } else { format!("channels {}-{}", js_str(made[0].get(0)), js_str(made[made.len() - 1].get(0))) };
    let ats = made.iter().map(|f| js_str(f.get(3))).collect::<Vec<_>>().join(", ");
    let unconf = if truthy(t.get("unconfirmed")) { " (profile UNCONFIRMED: check it on the fixture)" } else { "" };
    Ok(json!({"ok": true, "added": made.iter().map(|f| f[0].clone()).collect::<Vec<_>>(), "message": format!("Patched {} at {}/{}{}", what, num_str(u), ats, unconf)}))
}

fn edit_fixture(rig: &mut Value, a: &Value, o: &EditOpts) -> Result<Value, String> {
    let f = find_fx(rig, a.get("channel"))?;
    let t0 = type_of(rig, o, &fty(&f));
    let mut n = vec![
        f[0].clone(),
        present(a.get("type")).map(|v| json!(js_str(Some(v)))).unwrap_or_else(|| f[1].clone()),
        present(a.get("universe")).map(|v| jval(jn(Some(v)))).unwrap_or_else(|| f[2].clone()),
        present(a.get("address")).map(|v| jval(jn(Some(v)))).unwrap_or_else(|| f[3].clone()),
        present(a.get("label")).map(|v| json!(slice(&js_str(Some(v)), 60))).unwrap_or_else(|| f.get(4).cloned().unwrap_or(Value::Null)),
    ];
    if !truthy(n.get(4)) { n.truncate(4); }
    let n = Value::Array(n);
    let t = type_of(rig, o, &fty(&n));
    check_place(rig, o, &n, t.as_ref(), Some(fch(&f)))?;
    // Groups follow the fixture: its old light addresses come out, the new ones go in (same group names).
    let old_addrs = intensity_addrs(&f, t0.as_ref());
    let in_groups: Vec<String> = rig["groups"].as_object().map(|gs| gs.iter().filter(|(_, g)| jn(g.get("u")) == fu(&f) && old_addrs.iter().any(|x| expand(g.get("ch")).contains(x))).map(|(k, _)| k.clone()).collect()).unwrap_or_default();
    let old: HashSet<i64> = old_addrs.iter().copied().collect();
    for name in &in_groups {
        let keep: Vec<i64> = expand(rig["groups"][name].get("ch")).into_iter().filter(|x| !old.contains(x)).collect();
        let u = rig["groups"][name]["u"].clone();
        set_group(rig, name, u, &keep);
    }
    let ch = fch(&f);
    if let Some(fx) = rig["fixtures"].as_array_mut() { if let Some(x) = fx.iter_mut().find(|x| fch(x) == ch) { *x = n.clone(); } }
    use_type(rig, o, &fty(&n));
    let mut moved = vec![];
    for name in &in_groups {
        let list = expand(rig["groups"][name].get("ch"));
        if !list.is_empty() && jn(rig["groups"][name].get("u")) != fu(&n) { moved.push(name.clone()); continue; }
        let mut all = list;
        all.extend(intensity_addrs(&n, t.as_ref()));
        set_group(rig, name, n[2].clone(), &all);
    }
    let tail = if moved.is_empty() { String::new() } else { format!("; taken out of {} (that group is on another universe)", moved.join(", ")) };
    Ok(json!({"ok": true, "message": format!("Channel {} updated{}", js_str(f.get(0)), tail)}))
}

fn assign(rig: &mut Value, add: bool, a: &Value, o: &EditOpts) -> Result<Value, String> {
    let gname = js_str(a.get("group"));
    let Some(g) = rig["groups"].get(&gname).cloned() else { return Err(format!("No group {}", gname)) };
    let shown = g.get("label").filter(|l| truthy(Some(l))).map(|l| js_str(Some(l))).unwrap_or_else(|| gname.clone());
    let chans = parse_list(a.get("channels"))?;
    if chans.is_empty() { return Err("Which channels?".into()); }
    let mut addrs = expand(g.get("ch"));
    let fx = rig["fixtures"].as_array().cloned().unwrap_or_default();
    let missing: Vec<i64> = chans.iter().copied().filter(|c| !fx.iter().any(|f| fch(f) == *c as f64)).collect();
    let list: Vec<Value> = chans.iter().filter_map(|c| fx.iter().find(|f| fch(f) == *c as f64).cloned()).collect();
    if list.is_empty() {
        let many = chans.len() > 1;
        return Err(format!("Channel{} {} {} patched", if many { "s" } else { "" }, spec(&chans), if many { "aren't" } else { "isn't" }));
    }
    let chs = |l: &[Value]| l.iter().map(|f| fch(f) as i64).collect::<Vec<_>>();
    if add {
        let mut us: Vec<f64> = vec![];
        for f in &list { if !us.contains(&fu(f)) { us.push(fu(f)); } }
        let gu = jn(g.get("u"));
        let u = if !addrs.is_empty() { gu } else if truthy(g.get("u")) && us.contains(&gu) { gu } else { us[0] };
        let other: Vec<Value> = list.iter().filter(|f| fu(f) != u).cloned().collect();
        if !other.is_empty() {
            let mut ous: Vec<String> = vec![];
            for f in &other { let s = js_str(f.get(2)); if !ous.contains(&s) { ous.push(s); } }
            return Err(format!("{} plays on universe {}, and {} {} on universe {}. A group stays on one universe: make another group for those.",
                shown, num_str(u), spec(&chs(&other)), if other.len() > 1 { "are" } else { "is" }, ous.join(", ")));
        }
        for f in &list { addrs.extend(intensity_addrs(f, type_of(rig, o, &fty(f)).as_ref())); }
        set_group(rig, &gname, jval(u), &addrs);
    } else {
        let out: HashSet<i64> = list.iter().flat_map(|f| intensity_addrs(f, type_of(rig, o, &fty(f)).as_ref())).collect();
        addrs.retain(|x| !out.contains(x));
        set_group(rig, &gname, g.get("u").cloned().unwrap_or(Value::Null), &addrs);
    }
    let skipped = if missing.is_empty() { String::new() } else { format!(" ({} not patched, skipped)", spec(&missing)) };
    Ok(json!({"ok": true, "message": format!("{} {} {} {}{}", if add { "Added" } else { "Took" }, spec(&chs(&list)), if add { "to" } else { "out of" }, shown, skipped)}))
}

fn clean(o: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(m) = o.and_then(|x| x.as_object()) {
        for (k, v) in m {
            if k.is_empty() || v.is_null() || v.as_str() == Some("") { continue; }
            let x = jn(Some(v));
            if !x.is_finite() { continue; }
            out.insert(slice(k, 40), num((js_round(x * 10.0) / 10.0).clamp(0.0, 100.0)));
        }
    }
    out
}
fn save_palette(rig: &mut Value, a: &Value) -> Result<Value, String> {
    let kind = js_str(a.get("kind"));
    let Some(sh) = short(&kind) else { return Err("Palette kind is ip, cp or pr".into()) };
    if !rig["palettes"].get(&kind).map(|k| k.is_object()).unwrap_or(false) { rig["palettes"][&kind] = json!({}); }
    let given = js_str(present(a.get("id")).or(Some(&json!("")))).trim().to_string();
    let id = if !given.is_empty() { given } else {
        let max = rig["palettes"][&kind].as_object().map(|k| k.keys().map(|x| jn(Some(&json!(x)))).filter(|x| x.is_finite()).fold(0.0, f64::max)).unwrap_or(0.0);
        num_str(max + 1.0)
    };
    let ok_id = { let (w, f) = id.split_once('.').unwrap_or((&id, "")); let d = |s: &str, n: usize| (1..=n).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit()); d(w, 4) && (!id.contains('.') || d(f, 3)) };
    if !ok_id { return Err("Palette numbers are like 1, 12 or 3.5".into()); }
    let old = rig["palettes"][&kind].get(&id).cloned();
    let lab = present(a.get("label")).cloned().or_else(|| old.as_ref().and_then(|p| present(p.get("label")).cloned())).map(|l| js_str(Some(&l))).unwrap_or_else(|| format!("{} {}", sh, id));
    let mut p = Map::new();
    p.insert("label".into(), json!(slice(&lab, 40)));
    let lvl = match a.get("level") { Some(Value::Null) => None, Some(v) => Some(v.clone()), None => old.as_ref().and_then(|p| present(p.get("level")).cloned()) };
    if let Some(l) = lvl.filter(|l| l.as_str() != Some("")) { p.insert("level".into(), jval(jn(Some(&l)).min(100.0).max(0.0))); }
    let all = clean(present(a.get("all")).or_else(|| old.as_ref().and_then(|p| present(p.get("all")))));
    if !all.is_empty() { p.insert("all".into(), Value::Object(all)); }
    for k in ["byType", "byFixture"] {
        let src = present(a.get(k)).cloned().or_else(|| old.as_ref().and_then(|p| present(p.get(k)).cloned()));
        if let Some(m) = src.as_ref().filter(|s| truthy(Some(s))).and_then(|s| s.as_object()) {
            let o: Map<String, Value> = m.iter().map(|(x, v)| (x.clone(), clean(Some(v)))).filter(|(_, v)| !v.is_empty()).map(|(x, v)| (x, Value::Object(v))).collect();
            if !o.is_empty() { p.insert(k.into(), Value::Object(o)); }
        }
    }
    if kind == "ip" && p.get("level").map(|l| l.is_null()).unwrap_or(true) && !p.contains_key("byFixture") { return Err("An intensity palette needs a level".into()); }
    if kind == "cp" && !p.contains_key("all") && !p.contains_key("byType") && !p.contains_key("byFixture") { return Err("A colour palette needs at least one colour value".into()); }
    let label = js_str(p.get("label"));
    rig["palettes"][&kind][&id] = Value::Object(p);
    Ok(json!({"ok": true, "kind": kind, "id": id, "message": format!("{} {} {} {}", sh, id, label, if old.is_some() { "updated" } else { "recorded" })}))
}

/// Fixture profiles that aren't in a station's Eos export, offered on the Patch screen (src/profiles.js):
/// every *.json in dir with {types: {id: {model, footprint, params}}}. "status": "unconfirmed" marks them all.
pub fn load_library(dir: &std::path::Path, label: &str) -> Map<String, Value> {
    let mut out = Map::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    let mut files: Vec<String> = rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().to_string()).filter(|f| f.ends_with(".json")).collect();
    files.sort();
    for f in files {
        let doc: Value = match std::fs::read_to_string(dir.join(&f)).ok().and_then(|s| serde_json::from_str(&s).ok()) { Some(d) => d, None => { eprintln!("Fixture profiles {}: can't read it", f); continue; } };
        let unconf_all = doc.get("status").and_then(|s| s.as_str()) == Some("unconfirmed");
        for (id, t) in doc.get("types").and_then(|t| t.as_object()).cloned().unwrap_or_default() {
            let fp = jn(t.get("footprint"));
            if t.get("patchable") == Some(&json!(false)) || !(fp > 0.0) || !t.get("params").map(|p| p.is_array()).unwrap_or(false) { continue; }
            let mut e = Map::new();
            e.insert("model".into(), t.get("model").filter(|m| truthy(Some(m))).cloned().unwrap_or_else(|| json!(id)));
            e.insert("footprint".into(), t["footprint"].clone());
            e.insert("params".into(), t["params"].clone());
            if truthy(t.get("virtualIntensity")) { e.insert("virtualIntensity".into(), json!(true)); }
            if truthy(t.get("cct")) { e.insert("cct".into(), t["cct"].clone()); }
            if unconf_all || truthy(t.get("unconfirmed")) { e.insert("unconfirmed".into(), json!(true)); }
            e.insert("source".into(), json!(format!("{}/{}", label, f)));
            if truthy(t.get("_note")) { e.insert("note".into(), t["_note"].clone()); }
            out.insert(id, Value::Object(e));
        }
    }
    out
}
