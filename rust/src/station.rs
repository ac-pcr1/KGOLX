//! Station profiles: the same checks, panel tabs and simulation start as src/station.js, on the raw station file.
use crate::engine::{parse_channels, Engine, Opts};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

const RESERVED_TABS: [&str; 2] = ["looks", "log"];

fn obj(v: &Value) -> Map<String, Value> { v.as_object().cloned().unwrap_or_default() }
fn strs(v: &Value) -> Vec<String> { v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default() }

pub struct Check { pub errors: Vec<String>, pub warnings: Vec<String> }

/// The name every page, the browser tab, the status page and the Companion export show, from the station
/// profile's "product" block, so the same code carries each station's own name (src/station.js productOf).
pub const PRODUCT_DEFAULT: &str = "Studio LX";
fn text(v: Option<&Value>) -> Option<String> { v.and_then(|x| x.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) }
fn is_colour(s: &str) -> bool { s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit()) }
pub fn product_of(config: &Value) -> Value {
    let p = config.get("product").cloned().unwrap_or(json!({}));
    let name = text(p.get("name")).or_else(|| text(config.pointer("/panel/title"))).or_else(|| text(config.pointer("/controller/name"))).unwrap_or_else(|| PRODUCT_DEFAULT.into());
    let colour = p.get("colour").and_then(|v| v.as_str()).filter(|s| is_colour(s)).map(|s| s.to_lowercase());
    json!({"name": name, "short": text(p.get("short")).unwrap_or_else(|| name.clone()), "colour": colour, "logo": text(p.get("logo"))})
}

/// Check a station file. Errors stop the controller from starting; warnings are logged.
pub fn check(config: &Value) -> Check {
    let mut errors = vec![];
    let mut warnings = vec![];
    let spaces: Vec<Value> = config.get("spaces").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if spaces.is_empty() { errors.push("No spaces defined".to_string()); }
    match config.get("product") {
        None => {}
        Some(Value::Object(p)) => {
            if p.contains_key("name") && text(p.get("name")).is_none() { errors.push("product.name must be text, like \"WXYZ LX\"".into()); }
            if let Some(c) = p.get("colour") { if !c.as_str().map(is_colour).unwrap_or(false) { warnings.push(format!("product.colour {} is not a #rrggbb colour; the default is used", c)); } }
            if let Some(l) = p.get("logo") {
                let bad = match text(Some(l)) { None => true, Some(s) => s.starts_with('/') || s.contains("..") };
                if bad { errors.push("product.logo must be a path inside the station folder, like \"brand/logo.svg\"".into()); }
            }
        }
        Some(_) => errors.push("\"product\" must be an object with name, colour and logo".into()),
    }
    let mut by_id: HashMap<String, Value> = HashMap::new();
    let id_ok = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    for s in &spaces {
        let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !id_ok(&id) { errors.push(format!("Space id \"{}\" must be letters, digits, - or _", id)); }
        else if by_id.contains_key(&id) { errors.push(format!("Space id \"{}\" is used twice", id)); }
        else { by_id.insert(id.clone(), s.clone()); }
        let looks = obj(s.get("looks").unwrap_or(&Value::Null));
        let chases = obj(s.get("chases").unwrap_or(&Value::Null));
        let groups = obj(s.get("groups").unwrap_or(&Value::Null));
        if looks.is_empty() { errors.push(format!("Space {}: no looks", id)); }
        for key in ["dayparts", "specials", "presets"] {
            for n in strs(s.get(key).unwrap_or(&Value::Null)) {
                if !looks.contains_key(&n) { errors.push(format!("Space {}: {} names look \"{}\", which is not in its looks", id, key, n)); }
            }
        }
        for n in strs(s.get("hits").unwrap_or(&Value::Null)) {
            if !chases.contains_key(&n) { errors.push(format!("Space {}: hits names chase \"{}\", which is not in its chases", id, n)); }
        }
        if let Some(g) = s.get("cct").and_then(|c| c.get("group")).and_then(|g| g.as_str()) {
            if !groups.contains_key(g) { errors.push(format!("Space {}: cct group \"{}\" is not one of its groups", id, g)); }
        }
        for (ln, l) in &looks {
            for g in obj(l.get("groups").unwrap_or(&Value::Null)).keys() {
                if !groups.contains_key(g) { warnings.push(format!("Space {}, look {}: group \"{}\" is not one of its groups", id, ln, g)); }
            }
        }
    }
    // Two spaces on the same universe and channel would fight (highest level wins). Allowed, but say so.
    let mut owner: HashMap<(i64, u16), String> = HashMap::new();
    for s in &spaces {
        let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        for (g, def) in obj(s.get("groups").unwrap_or(&Value::Null)) {
            let u = def.get("u").or_else(|| s.get("universe")).map(crate::util::to_num).unwrap_or(f64::NAN) as i64;
            let chans = match parse_channels(def.get("ch").unwrap_or(&Value::Null)) {
                Ok(c) => c,
                Err(e) => { errors.push(format!("Space {}, group {}: {}", id, g, e)); vec![] }
            };
            for c in chans {
                match owner.get(&(u, c)) {
                    Some(o) if *o != id => { warnings.push(format!("Universe {} channel {} is patched in both {} and {}", u, c, o, id)); break; }
                    _ => { owner.insert((u, c), id.clone()); }
                }
            }
        }
    }
    // Triggers must point at spaces, looks and chases that exist.
    fn check_action(where_: &str, a: &Value, by_id: &HashMap<String, Value>, errors: &mut Vec<String>) {
        if !a.is_object() { return; }
        for k in ["panic", "release"] {
            if let Some(t) = a.get(k).and_then(|v| v.as_str()) {
                if t != "all" && !by_id.contains_key(t) { errors.push(format!("{}: {} names unknown space \"{}\"", where_, k, t)); }
            }
        }
        if let Some(sp) = a.get("space").and_then(|v| v.as_str()) {
            match by_id.get(sp) {
                None => errors.push(format!("{}: unknown space \"{}\"", where_, sp)),
                Some(s) => {
                    if let Some(l) = a.get("look").and_then(|v| v.as_str()) {
                        if s.get("looks").and_then(|x| x.get(l)).is_none() { errors.push(format!("{}: space {} has no look \"{}\"", where_, sp, l)); }
                    }
                    if let Some(c) = a.get("chase").and_then(|v| v.as_str()) {
                        if s.get("chases").and_then(|x| x.get(c)).is_none() { errors.push(format!("{}: space {} has no chase \"{}\"", where_, sp, c)); }
                    }
                }
            }
        }
        if let Some(o) = a.get("onOpen") { check_action(&format!("{} (open)", where_), o, by_id, errors); }
    }
    let t = config.get("triggers").cloned().unwrap_or(Value::Null);
    for sect in ["rosstalk", "gpi", "cc", "closures"] {
        for (k, a) in obj(t.get(sect).unwrap_or(&Value::Null)) {
            if !k.starts_with('_') { check_action(&format!("Trigger {} \"{}\"", sect, k), &a, &by_id, &mut errors); }
        }
    }
    if let Some(st) = config.pointer("/panel/studio") {
        let id = st.as_str().unwrap_or("");
        if !by_id.contains_key(id) { errors.push(format!("panel.studio names unknown space \"{}\"", id)); }
    }
    for tab in config.pointer("/panel/tabs").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
        let tid = tab.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if tid.is_empty() || RESERVED_TABS.contains(&tid) { errors.push(format!("Panel tab id \"{}\" is missing or reserved", tid)); }
        let ids = tab.get("spaces").map(strs).unwrap_or_else(|| vec![tid.to_string()]);
        for id in ids { if !by_id.contains_key(&id) { errors.push(format!("Panel tab {}: unknown space \"{}\"", tid, id)); } }
    }
    for (id, look) in obj(config.pointer("/simulation/looks").unwrap_or(&Value::Null)) {
        if id.starts_with('_') { continue; }
        let l = look.as_str().unwrap_or("");
        if by_id.get(&id).and_then(|s| s.get("looks")).and_then(|x| x.get(l)).is_none() { warnings.push(format!("Simulation start: {}/{} not found", id, l)); }
    }
    Check { errors, warnings }
}

/// The panel's tabs. With no "panel.tabs", every space gets a tab and on/off spaces share one.
pub fn resolve_panel(config: &Value) -> Value {
    let spaces: Vec<Value> = config.get("spaces").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let p = config.get("panel").cloned().unwrap_or(json!({}));
    let kind = |id: &str| spaces.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(id)).and_then(|s| s.get("kind")).and_then(|k| k.as_str()).map(String::from);
    let mut tabs: Vec<Value> = vec![];
    let mut used: HashSet<String> = HashSet::new();
    let mut add = |id: &str, label: &str, ids: Vec<String>, title: Option<&str>, view: Option<&str>, used: &mut HashSet<String>| {
        let ids: Vec<String> = ids.into_iter().filter(|x| !used.contains(x)).collect();
        if ids.is_empty() { return; }
        for x in &ids { used.insert(x.clone()); }
        let v = view.map(String::from).unwrap_or_else(|| if ids.len() > 1 || ids.iter().all(|x| kind(x).as_deref() == Some("onoff")) { "grid".into() } else { "space".into() });
        tabs.push(json!({"id": id, "label": label, "title": title.unwrap_or(label), "spaces": ids, "view": v}));
    };
    for t in p.get("tabs").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
        let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let label = t.get("label").and_then(|v| v.as_str()).unwrap_or(&id).to_string();
        let ids = t.get("spaces").map(strs).unwrap_or_else(|| vec![id.clone()]);
        add(&id, &label, ids, t.get("title").and_then(|v| v.as_str()), t.get("view").and_then(|v| v.as_str()), &mut used);
    }
    let rest: Vec<&Value> = spaces.iter().filter(|s| !used.contains(s.get("id").and_then(|v| v.as_str()).unwrap_or(""))).collect();
    let onoff: Vec<String> = rest.iter().filter(|s| s.get("kind").and_then(|k| k.as_str()) == Some("onoff")).filter_map(|s| s.get("id").and_then(|v| v.as_str()).map(String::from)).collect();
    for s in rest {
        let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let name = s.get("name").and_then(|v| v.as_str()).unwrap_or(&id).to_string();
        if s.get("kind").and_then(|k| k.as_str()) == Some("onoff") {
            if onoff.first() == Some(&id) {
                if onoff.len() > 1 {
                    let label = p.get("onoffLabel").and_then(|v| v.as_str()).unwrap_or("On/off").to_string();
                    add("onoff", &label, onoff.clone(), None, None, &mut used);
                } else { add(&id, &name, onoff.clone(), None, None, &mut used); }
            }
        } else { add(&id, &name, vec![id.clone()], None, None, &mut used); }
    }
    let mut tab_of = Map::new();
    for t in &tabs {
        for id in strs(&t["spaces"]) { tab_of.insert(id, t["id"].clone()); }
    }
    let title = text(p.get("title")).unwrap_or_else(|| product_of(config)["name"].as_str().unwrap_or(PRODUCT_DEFAULT).to_string());
    // The Studio: panel.studio, else the first space that isn't on/off.
    let sid = |s: &Value| s.get("id").and_then(|v| v.as_str()).map(String::from);
    let studio = p.get("studio").and_then(|v| v.as_str()).filter(|id| spaces.iter().any(|s| sid(s).as_deref() == Some(*id))).map(String::from)
        .or_else(|| spaces.iter().find(|s| s.get("kind").and_then(|k| k.as_str()) != Some("onoff")).or_else(|| spaces.first()).and_then(sid));
    json!({"title": title, "studio": studio, "tabs": tabs, "tabOf": tab_of, "notes": p.get("notes").cloned().unwrap_or(json!({}))})
}

/// Starting looks for --sim. Without a "simulation" block, spaces with a light sensor get a dusk reading.
pub fn simulation_start(engine: &mut Engine, config: &Value) {
    for (id, look) in obj(config.pointer("/simulation/looks").unwrap_or(&Value::Null)) {
        if id.starts_with('_') || !engine.spaces.contains_key(&id) { continue; }
        if let Some(l) = look.as_str() { let _ = engine.fire(&id, l, &Opts::new("system"), Some(0.0)); }
    }
    let lux: Vec<(String, f64)> = match config.pointer("/simulation/lux") {
        Some(Value::Object(m)) => m.iter().filter(|(k, _)| !k.starts_with('_')).map(|(k, v)| (k.clone(), crate::util::to_num(v))).collect(),
        _ => engine.spaces.values().filter(|s| s.sensor.is_some()).map(|s| (s.id.clone(), 150.0)).collect(),
    };
    for (id, l) in lux { if engine.spaces.contains_key(&id) { let _ = engine.sensor_reading(&id, l); } }
}

/// The space Companion's /api/chase uses with no space given: the first with hits, else the first space.
pub fn default_hit_space(config: &Value) -> Option<String> {
    let spaces = config.get("spaces")?.as_array()?;
    spaces.iter().find(|s| s.get("hits").and_then(|h| h.as_array()).map(|a| !a.is_empty()).unwrap_or(false))
        .or_else(|| spaces.first())
        .and_then(|s| s.get("id")).and_then(|v| v.as_str()).map(String::from)
}

/// {id, name} for the panel and the feed.
pub fn station_of(config: &Value) -> (String, String) {
    let id = config.pointer("/station/id").and_then(|v| v.as_str()).unwrap_or("default").to_string();
    let name = config.pointer("/station/name").and_then(|v| v.as_str()).map(String::from)
        .unwrap_or_else(|| product_of(config)["name"].as_str().unwrap_or(PRODUCT_DEFAULT).to_string());
    (id, name)
}
