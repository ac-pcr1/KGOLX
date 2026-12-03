//! Station profiles, from test/station.test.js: every station file loads, its triggers all land,
//! a new space is config only, and tabs fill themselves in.
mod common;
use common::*;
use studio_lx::engine::Engine;
use studio_lx::station::{check, resolve_panel};
use studio_lx::triggers::{handle_closure, handle_rosstalk};
use serde_json::{json, Value};

fn root() -> std::path::PathBuf { std::path::PathBuf::from(format!("{}/..", env!("CARGO_MANIFEST_DIR"))) }
fn ids() -> Vec<String> { studio_lx::stations::station_ids(&root()) }
fn ids_of(v: &Value, key: &str) -> Vec<String> { v.as_array().unwrap().iter().map(|x| x[key].as_str().unwrap().to_string()).collect() }

#[test]
fn every_station_file_loads_with_no_errors() {
    assert_eq!(ids(), vec!["kfsn", "kgo"]);
    for id in ids() {
        let c = station(&id);
        assert_eq!(check(&c).errors, Vec::<String>::new(), "{}", id);
        let t = T::with(c);
        assert_eq!(t.e.station.0, id);
    }
}

#[test]
fn kfsn_main_studio_and_one_flashcam() {
    let t = T::new("kfsn");
    assert_eq!(t.e.spaces.keys().cloned().collect::<Vec<_>>(), vec!["main", "flashcam1"]);
    assert_eq!(t.e.spaces["main"].universes, vec![1, 2]);
    assert_eq!(t.e.spaces["flashcam1"].universes, vec![3]);
    let st = t.e.state();
    assert_eq!(st["station"]["name"], "KFSN ABC30 Fresno");
    assert_eq!(st["panel"]["title"], "KFSN LX");
    assert_eq!(st["product"]["name"], "KFSN LX");
    assert_eq!(st["panel"]["studio"], "main");
    let tabs: Vec<(String, String)> = st["panel"]["tabs"].as_array().unwrap().iter()
        .map(|x| (x["id"].as_str().unwrap().into(), x["view"].as_str().unwrap().into())).collect();
    assert_eq!(tabs, vec![("main".into(), "space".into()), ("flashcam".into(), "grid".into())]);
    let main = st["spaces"].as_array().unwrap().iter().find(|s| s["id"] == "main").unwrap().clone();
    assert_eq!(main["dayparts"], json!(["am", "midday", "pm", "night"]));
    assert_eq!(ids_of(&main["hits"], "name"), vec!["bigwin", "flash"]);
}

#[test]
fn every_mapped_trigger_in_every_station_lands() {
    for id in ids() {
        let c = station(&id);
        let tr = c["triggers"].clone();
        for text in tr["rosstalk"].as_object().map(|m| m.keys().cloned().collect::<Vec<_>>()).unwrap_or_default() {
            if text.starts_with('_') { continue; }
            let mut t = T::with(c.clone());
            let res = handle_rosstalk(&mut t.e, &tr, &text, "rosstalk");
            let ok = matches!(&res, Some(Ok(v)) if v["ok"] != false);
            assert!(ok, "{}: \"{}\" → {:?}", id, text, res);
        }
        for n in tr["closures"].as_object().map(|m| m.keys().cloned().collect::<Vec<_>>()).unwrap_or_default() {
            if n.starts_with('_') { continue; }
            let mut t = T::with(c.clone());
            let res = handle_closure(&mut t.e, &tr, n.parse().unwrap(), "closed", "closure");
            let ok = matches!(&res, Ok(v) if v["ok"] != false);
            assert!(ok, "{}: closure {} → {:?}", id, n, res);
        }
    }
}

#[test]
fn a_bad_station_file_is_refused_with_every_problem_listed() {
    let mut c = station("kfsn");
    c["spaces"][0]["dayparts"].as_array_mut().unwrap().push(json!("dawn"));
    c["spaces"][0]["hits"].as_array_mut().unwrap().push(json!("fireworks"));
    c["triggers"]["rosstalk"]["macro on KFSN-WX"] = json!({"space": "weather", "look": "on"});
    c["triggers"]["closures"]["3"] = json!({"space": "main", "look": "nope"});
    c["panel"]["tabs"].as_array_mut().unwrap().push(json!({"id": "log", "label": "x", "spaces": ["main"]}));
    let errs = check(&c).errors;
    assert_eq!(errs.len(), 5, "{}", errs.join("\n"));
    let clock = FakeClock::new(0.0);
    let err = Engine::new(&cfg(&c), clock.clock(), None).err().expect("refused");
    assert!(err.contains("5 problems"), "{}", err);
}

#[test]
fn overlapping_patch_is_a_warning_not_a_failure() {
    let mut c = station("kfsn");
    c["spaces"][1]["universe"] = json!(1);
    let t = T::with(c);
    assert!(t.e.warnings.iter().any(|w| w.contains("Universe 1 channel 1 is patched in both main and flashcam1")), "{:?}", t.e.warnings);
}

#[test]
fn adding_a_space_is_config_only() {
    let mut c = station("kfsn");
    c["spaces"].as_array_mut().unwrap().push(json!({
        "id": "weather", "name": "Weather Wall", "kind": "set", "universe": 4, "priority": 150, "idleShutoffMin": 120,
        "groups": {"key": {"ch": "1-6"}, "fill": {"ch": "7-12"}},
        "presets": ["standard", "severe"],
        "looks": {
            "standard": {"label": "Standard", "fade": 2, "groups": {"key": 80, "fill": 50}},
            "severe": {"label": "Severe weather", "fade": 1, "groups": {"key": 100, "fill": 70}},
            "work": {"label": "Work light", "fade": 0, "groups": {"key": 100, "fill": 100}},
            "off": {"label": "Off", "fade": 2, "groups": {}}
        }
    }));
    c["triggers"]["rosstalk"]["macro on KFSN-WX-SEVERE"] = json!({"space": "weather", "look": "severe"});
    c["spaces"].as_array_mut().unwrap().push(json!({"id": "flashcam2", "name": "FlashCam 2", "kind": "onoff", "universe": 5,
        "groups": {"all": {"ch": "1-4"}}, "looks": {"on": {"label": "On", "fade": 1, "groups": {"all": 80}}, "off": {"label": "Off", "fade": 1, "groups": {}}}}));
    for tab in c["panel"]["tabs"].as_array_mut().unwrap() {
        if tab["id"] == "flashcam" { tab["spaces"].as_array_mut().unwrap().push(json!("flashcam2")); }
    }
    assert_eq!(check(&c).warnings, Vec::<String>::new());
    let mut t = T::with(c.clone());
    let tr = t.triggers();
    handle_rosstalk(&mut t.e, &tr, "macro on KFSN-WX-SEVERE", "rosstalk").unwrap().unwrap();
    t.e.fire("flashcam2", "on", &o("panel"), Some(0.0)).unwrap();
    t.adv(5000.0);
    assert_eq!(t.ch(4, 1), 255);
    assert_eq!(t.ch(5, 1), r(80.0 * 2.55));
    let p = resolve_panel(&c);
    assert_eq!(ids_of(&p["tabs"], "id"), vec!["main", "flashcam", "weather"], "a space left out of the tabs still gets one");
    let fc = p["tabs"].as_array().unwrap().iter().find(|x| x["id"] == "flashcam").unwrap().clone();
    assert_eq!(fc["spaces"], json!(["flashcam1", "flashcam2"]));
    let lv = t.e.group_levels();
    assert_eq!(lv["weather"]["master"].as_f64().unwrap().round(), 85.0, "the feed carries it (key 100, fill 70)");
}

#[test]
fn with_no_panel_block_tabs_come_from_the_spaces() {
    let mut c = station("kgo");
    c.as_object_mut().unwrap().remove("panel");
    let p = resolve_panel(&c);
    assert_eq!(ids_of(&p["tabs"], "id"), vec!["main", "greenscreen", "interview", "rooftop", "onoff"]);
    assert_eq!(p["tabs"].as_array().unwrap().last().unwrap()["view"], "grid");
    assert_eq!(p["tabOf"]["flashcam3"], "onoff");
}

#[test]
fn product_and_studio_come_from_the_station_profile() {
    use studio_lx::station::{product_of, PRODUCT_DEFAULT};
    use studio_lx::stations::{brand_file, data_dir_for, default_station, station_dir, station_file};
    assert_eq!(product_of(&station("kgo")), json!({"name": "KGO LX", "short": "KGO", "colour": "#2d8cff", "logo": "brand/logo.svg"}));
    assert_eq!(product_of(&json!({"spaces": []}))["name"], PRODUCT_DEFAULT);
    assert_eq!(product_of(&json!({"controller": {"name": "Old Name"}}))["name"], "Old Name");
    let mut bad = station("kfsn");
    bad["product"] = json!({"name": "", "logo": "../../etc/passwd", "colour": "blue"});
    let c = check(&bad);
    assert!(c.errors.iter().any(|e| e.contains("product.name")) && c.errors.iter().any(|e| e.contains("product.logo")), "{:?}", c.errors);
    assert!(c.warnings.iter().any(|w| w.contains("product.colour")));
    let mut s = station("kfsn");
    s["panel"]["studio"] = json!("nowhere");
    assert!(check(&s).errors.iter().any(|e| e.contains("panel.studio")));
    let mut moved = station("kfsn");
    moved["spaces"].as_array_mut().unwrap().reverse();
    assert_eq!(resolve_panel(&moved)["studio"], "main");
    // Folders: profile, logo, default station; older data/<id>/ still loads.
    let r = root();
    for id in ids() {
        assert_eq!(station_file(&r, &id), station_dir(&r, &id).join("station.json"));
        assert!(brand_file(&station_dir(&r, &id), station(&id)["product"]["logo"].as_str()).is_some(), "{}", id);
    }
    assert_eq!(brand_file(&station_dir(&r, "kgo"), Some("../kfsn/brand/logo.svg")), None);
    assert_eq!(default_station(&r, None).unwrap(), std::fs::read_to_string(r.join("stations/default")).unwrap().trim());
    assert_eq!(default_station(&r, Some("kfsn".into())).unwrap(), "kfsn");
    let tmp = std::env::temp_dir().join(format!("lxS-{}", std::process::id()));
    std::fs::create_dir_all(tmp.join("data/kgo")).unwrap();
    assert_eq!(data_dir_for(&tmp, "kgo"), tmp.join("data/kgo"));
    assert_eq!(data_dir_for(&tmp, "kfsn"), tmp.join("stations/kfsn/data"));
    let _ = std::fs::remove_dir_all(&tmp);
}
