//! The layered Studio, preview and delete-look tests from test/layers.test.js.
mod common;
use common::*;
use studio_lx::config::LookDef;
use studio_lx::engine::Opts;
use serde_json::{json, Value};

fn layers() -> Value {
    let p = format!("{}/../test/fixtures/layers-station.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}
fn v(pct: f64) -> u8 { (pct * 2.55).round() as u8 }
fn o() -> Opts { Opts::new("api") }
fn space(t: &T) -> Value { t.e.state()["spaces"][0].clone() }
fn def(v: Value) -> LookDef { serde_json::from_value(v).unwrap() }

#[test]
fn talent_look_with_then_fires_its_scenic_look_on_top() {
    let mut t = T::with(layers());
    t.e.fire("main", "am", &o(), None).unwrap();
    t.adv(10.0);
    assert_eq!(space(&t)["stack"], json!(["am", "set_am"]));
    assert_eq!(space(&t)["lookLabel"], json!("Morning + Morning Set"));
    assert_eq!(t.ch(1, 1), v(80.0));
    assert_eq!(t.ch(1, 5), v(80.0));
    assert_eq!(t.ch(1, 9), v(20.0));
}

#[test]
fn scenic_look_changes_only_the_addresses_it_names() {
    let mut t = T::with(layers());
    t.e.fire("main", "night", &o(), None).unwrap();
    t.e.fire("main", "atg", &o(), None).unwrap();
    t.adv(10.0);
    assert_eq!(space(&t)["stack"], json!(["night", "atg"]));
    assert_eq!(t.ch(1, 1), v(60.0));
    assert_eq!(t.ch(1, 5), v(100.0));
    assert_eq!(t.ch(1, 7), v(100.0));
    t.e.fire("main", "couch", &o(), None).unwrap();
    t.adv(10.0);
    assert_eq!(t.ch(1, 3), v(40.0));
    assert_eq!(t.ch(1, 5), v(100.0));
    t.e.fire("main", "night", &o(), None).unwrap();
    t.adv(10.0);
    assert_eq!(space(&t)["stack"], json!(["night"]));
    assert_eq!(t.ch(1, 3), 0);
    assert_eq!(t.ch(1, 7), 0);
    t.e.fire("main", "off", &o(), None).unwrap();
    t.adv(10.0);
    assert_eq!(space(&t)["stack"], json!(["off"]));
    assert_eq!(t.ch(1, 1), 0);
}

#[test]
fn preview_shows_the_edit_live_and_firing_ends_it() {
    let mut t = T::with(layers());
    t.e.fire("main", "night", &o(), None).unwrap();
    t.adv(10.0);
    assert_eq!(t.e.set_preview("main", Some(&def(json!({"channels": {"1/1": 25}}))), &o(), Some(0.0)).unwrap()["ok"], json!(true));
    t.adv(10.0);
    assert_eq!(space(&t)["preview"], json!(true));
    assert_eq!(t.ch(1, 1), v(25.0));
    assert_eq!(t.ch(1, 2), 0);
    t.e.fire("main", "night", &o(), None).unwrap();
    t.adv(10.0);
    assert_eq!(space(&t)["preview"], json!(false));
    assert_eq!(t.ch(1, 1), v(60.0));
}

#[test]
fn on_air_edit_lock_refuses_preview_even_with_override_and_going_on_air_ends_one() {
    let mut t = T::with(layers());
    t.e.fire("main", "am", &o(), None).unwrap(); t.adv(5000.0);
    let d = def(json!({"channels": {"1/1": 25}}));
    t.e.set_preview("main", Some(&d), &o(), Some(0.0)).unwrap(); t.adv(10.0);
    assert_eq!(t.ch(1, 1), v(25.0));
    t.e.set_on_air("main", true, &o()).unwrap(); t.adv(1000.0);
    assert_eq!(space(&t)["preview"], json!(false));
    assert_eq!(t.ch(1, 1), v(80.0));
    assert_eq!(t.e.set_preview("main", Some(&d), &Opts::new("panel"), None).unwrap()["refused"], json!("on-air edit lock"));
    assert_eq!(t.e.set_preview("main", Some(&d), &Opts::new("panel").with_override(true), None).unwrap()["ok"], json!(false));
}

#[test]
fn on_air_edit_lock_holds_the_old_version_until_fired() {
    let mut t = T::with(layers());
    t.e.fire("main", "am", &o(), None).unwrap(); t.adv(5000.0);
    t.e.set_on_air("main", true, &o()).unwrap();
    let mut d = t.e.look_def("main", "am").unwrap().clone();
    let mut chans = serde_json::to_value(&d).unwrap()["channels"].clone();
    if !chans.is_object() { chans = json!({}); }
    chans["1/1"] = json!(20);
    d = def({ let mut x = serde_json::to_value(&d).unwrap(); x["channels"] = chans.clone(); x });
    let r = t.e.save_look("main", "am", &d, "panel", "").unwrap();
    assert_eq!(r["held"], json!(true));
    t.adv(3000.0);
    assert_eq!(t.ch(1, 1), v(80.0));
    assert_eq!(space(&t)["held"], json!([{"look": "am", "onOutput": 1, "saved": 2}]));
    let mut b = T::with(layers());
    b.e.import_state(&t.e.export_state(true), true); b.adv(10.0);
    assert_eq!(space(&b)["held"].as_array().unwrap().len(), 1);
    let f = t.e.fire("main", "am", &Opts::new("rosstalk"), None).unwrap();
    assert_eq!(f["version"], json!(2));
    assert!(f["fade"].as_f64().is_some());
    t.adv(5000.0);
    assert_eq!(t.ch(1, 1), v(20.0));
    assert_eq!(space(&t)["held"], json!([]));
    t.e.set_on_air("main", false, &o()).unwrap();
    chans["1/1"] = json!(30);
    let d2 = def({ let mut x = serde_json::to_value(&d).unwrap(); x["channels"] = chans; x });
    t.e.save_look("main", "am", &d2, "panel", "").unwrap(); t.adv(3000.0);
    assert_eq!(t.ch(1, 1), v(30.0));
    let h = t.e.history("main", "am").unwrap();
    assert_eq!(h["versions"][0]["version"], json!(1));
    assert_eq!(h["versions"][0]["v"], json!(1));
}

#[test]
fn shared_rundown_go_fires_next_and_moves_on() {
    let mut t = T::with(layers());
    let rd = |t: &T| t.e.state()["rundown"].clone();
    assert_eq!(rd(&t)["rows"].as_array().unwrap().iter().map(|r| r["look"].clone()).collect::<Vec<_>>(), vec![json!("am"), json!("night")]);
    assert_eq!(rd(&t)["custom"], json!(false));
    let g = t.e.rundown_go(None, &Opts::new("panel")).unwrap();
    assert_eq!(g["ok"], json!(true)); assert_eq!(space(&t)["look"], json!("am")); assert_eq!(rd(&t)["next"], json!(1));
    t.e.set_rundown(Some(&json!([{"space": "main", "look": "am"}, {"space": "main", "look": "atg"}])), "panel").unwrap();
    assert_eq!(rd(&t)["custom"], json!(true));
    assert!(t.e.set_rundown(Some(&json!([{"space": "main", "look": "nope"}])), "panel").unwrap_err().contains("Unknown cue"));
    assert_eq!(t.e.rundown_cue(Some(2.0), 0.0).unwrap()["next"], json!(2));
    t.e.set_on_air("main", true, &o()).unwrap();
    assert_eq!(t.e.rundown_go(None, &Opts::new("panel")).unwrap()["refused"], json!("on-air lockout"));
    assert_eq!(rd(&t)["next"], json!(1));
    let tr = t.triggers();
    let r = studio_lx::triggers::handle_rosstalk(&mut t.e, &tr, "RUNDOWN GO", "pcr").unwrap().unwrap();
    assert_eq!(r["ok"], json!(true));
    assert_eq!(space(&t)["look"], json!("atg")); assert_eq!(rd(&t)["next"], json!(0));
    assert_eq!(t.e.rundown_cue(None, -1.0).unwrap()["next"], json!(2));
    let mut b = T::with(layers());
    b.e.import_state(&t.e.export_state(false), true);
    assert_eq!(b.e.state()["rundown"]["rows"].as_array().unwrap().len(), 2);
    t.e.set_rundown(None, "panel").unwrap(); assert_eq!(rd(&t)["custom"], json!(false));
}

#[test]
fn recorded_looks_keep_their_layer_and_can_be_deleted() {
    let mut t = T::with(layers());
    t.e.save_look("main", "promo2", &def(json!({"label": "Promo 2", "layer": "talent", "channels": {"1/4": 30}})), "api", "").unwrap();
    assert_eq!(t.e.look_def("main", "promo2").unwrap().layer.as_deref(), Some("talent"));
    let looks = space(&t)["looks"].clone();
    let find = |n: &str| looks.as_array().unwrap().iter().find(|l| l["name"] == json!(n)).unwrap().clone();
    assert_eq!(find("promo2")["recorded"], json!(true));
    assert_eq!(find("am")["recorded"], json!(false));
    t.e.fire("main", "promo2", &o(), None).unwrap();
    assert!(t.e.delete_look("main", "promo2", "api").unwrap_err().contains("live"));
    t.e.fire("main", "night", &o(), None).unwrap();
    assert_eq!(t.e.delete_look("main", "promo2", "api").unwrap()["ok"], json!(true));
    assert!(t.e.look_def("main", "promo2").is_none());
    assert!(t.e.delete_look("main", "am", "api").unwrap_err().contains("station file"));
}

#[test]
fn stack_and_preview_travel_in_the_snapshot() {
    let mut a = T::with(layers());
    let mut b = T::with(layers());
    a.e.fire("main", "am", &o(), None).unwrap();
    a.adv(10.0);
    a.e.set_preview("main", Some(&def(json!({"channels": {"1/2": 33}}))), &o(), Some(0.0)).unwrap();
    a.adv(10.0);
    b.e.import_state(&a.e.export_state(false), true);
    assert_eq!(space(&b)["stack"], json!(["am", "set_am"]));
    assert_eq!(space(&b)["preview"], json!(true));
    b.e.fire("main", "atg", &o(), None).unwrap();
    b.adv(10.0);
    assert_eq!(b.ch(1, 5), v(100.0));
    assert_eq!(b.ch(1, 1), v(80.0));
}

// ---- work lights default to off (test/worklights.test.js) ----
fn kgo() -> Value {
    let p = format!("{}/../stations/kgo/station.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}
fn wl(t: &T) -> Vec<u8> { [17, 33, 330].iter().map(|c| t.ch(1, *c)).collect() }

#[test]
fn kgo_studio_holds_work_lights_off_in_looks_whose_eos_cue_has_them_up() {
    let cfg = kgo();
    let main = cfg["spaces"].as_array().unwrap().iter().find(|s| s["id"] == "main").unwrap().clone();
    assert_eq!(main["workLights"], json!({"group": "work_lights", "inLooks": "off"}));
    assert!(main["looks"]["am"]["channels"]["1/33"].as_f64().unwrap() > 0.0);
    let mut t = T::with(cfg);
    t.e.fire("main", "am", &o(), None).unwrap();
    t.adv(20000.0);
    assert_eq!(wl(&t), vec![0, 0, 0]);
    assert_eq!(t.e.group_levels()["main"]["groups"]["work_lights"].as_f64(), Some(0.0));
}

#[test]
fn work_look_adds_work_lights_and_the_next_base_look_takes_them_out() {
    let mut t = T::with(kgo());
    t.e.fire("main", "night", &o(), None).unwrap();
    t.adv(20000.0);
    let before: Vec<u8> = (1..=512).map(|c| t.ch(2, c)).collect();
    t.e.fire("main", "work", &o(), None).unwrap();
    t.adv(1000.0);
    assert_eq!(wl(&t), vec![255, 255, 255]);
    assert_eq!((1..=512).map(|c| t.ch(2, c)).collect::<Vec<u8>>(), before);
    t.e.fire("main", "am", &o(), None).unwrap();
    t.adv(20000.0);
    assert_eq!(wl(&t), vec![0, 0, 0]);
}

#[test]
fn work_light_button_brings_work_lights_up_and_release_takes_them_off() {
    let mut t = T::with(kgo());
    t.e.fire("main", "midday", &o(), None).unwrap();
    t.adv(20000.0);
    t.e.panic("main", &o()).unwrap();
    t.adv(1000.0);
    assert_eq!(wl(&t), vec![255, 255, 255]);
    t.e.release("main", &o()).unwrap();
    t.adv(20000.0);
    assert_eq!(wl(&t), vec![0, 0, 0]);
}

#[test]
fn playback_priority_keeps_addresses_and_htp_takes_the_higher_intensity() {
    let mut t = T::with(layers());
    let with = |t: &T, n: &str, extra: Value| -> LookDef { let mut d = serde_json::to_value(t.e.look_def("main", n).unwrap()).unwrap(); for (k, x) in extra.as_object().unwrap() { d[k] = x.clone(); } def(d) };
    let d = with(&t, "atg", json!({"priority": 8}));
    t.e.save_look("main", "atg", &d, "api", "").unwrap();
    assert_eq!(t.e.look_def("main", "atg").unwrap().priority, Some(8));
    for n in ["night", "atg", "set_am"] { t.e.fire("main", n, &o(), None).unwrap(); }
    t.adv(10.0);
    assert_eq!(t.ch(1, 5), v(100.0));
    assert_eq!(t.ch(1, 6), 0);
    assert_eq!(t.ch(1, 1), v(60.0));
    let d = with(&t, "couch", json!({"channels": {"1/3": 40, "1/5": 30}, "priority": 9}));
    t.e.save_look("main", "couch", &d, "api", "").unwrap();
    t.e.fire("main", "couch", &o(), None).unwrap(); t.adv(10.0);
    assert_eq!(t.ch(1, 5), v(30.0));
    t.e.fire("main", "night", &o(), None).unwrap(); t.adv(10.0);
    assert_eq!(space(&t)["stack"], json!(["night"]));
    assert_eq!(t.ch(1, 5), 0);
    let d = with(&t, "set_am", json!({"channels": {"1/1": 30, "1/5": 80}, "intensity": "htp"}));
    t.e.save_look("main", "set_am", &d, "api", "").unwrap();
    t.e.fire("main", "set_am", &o(), None).unwrap(); t.adv(10.0);
    assert_eq!(t.ch(1, 1), v(60.0));
    assert_eq!(t.ch(1, 5), v(80.0));
    let r = t.e.set_look_playback("main", "set_am", None, Some(&json!("ltp")), "Programmer").unwrap();
    assert_eq!(r["intensity"], json!("ltp"));
    t.e.fire("main", "set_am", &o(), None).unwrap(); t.adv(10.0);
    assert_eq!(t.ch(1, 1), v(30.0));
    assert_eq!(t.e.look_def("main", "set_am").unwrap().intensity, None);
    let looks = space(&t)["looks"].clone();
    assert_eq!(looks.as_array().unwrap().iter().find(|l| l["name"] == "atg").unwrap()["priority"], json!(8));
    let d = with(&t, "atg", json!({"priority": 11}));
    assert!(t.e.save_look("main", "atg", &d, "api", "").unwrap_err().contains("1 to 10"));
    assert!(t.e.set_look_playback("main", "atg", None, Some(&json!("max")), "x").unwrap_err().contains("ltp or htp"));
    t.e.set_look_playback("main", "am", Some(&json!(7)), None, "x").unwrap();
    assert_eq!(t.e.render_look("main", "am").unwrap()[&1][4], v(40.0));
}

#[test]
fn sacn_priority_is_set_per_universe_and_panic_and_backup_follow_it() {
    let mut t = T::with(layers());
    assert_eq!(t.e.outputs()[&1].priority, 150);
    let r = t.e.set_universe_priority(1, Some(120), "Programmer").unwrap();
    assert_eq!((r["priority"].clone(), r["panic"].clone(), r["backup"].clone(), r["backupPanic"].clone()), (json!(120), json!(170), json!(110), json!(160)));
    assert_eq!(t.e.outputs()[&1].priority, 120);
    assert!(t.e.set_universe_priority(1, Some(195), "x").is_err());
    assert!(t.e.set_universe_priority(1, Some(5), "x").is_err());
    t.e.set_universe_priority(1, Some(190), "x").unwrap();
    assert_eq!(t.e.universe_priority(1)["panic"], json!(200));
    assert_eq!(t.e.rig_state["_universes"]["1"]["priority"], json!(190));
    t.e.set_universe_priority(1, None, "x").unwrap();
    assert_eq!(t.e.universe_priority(1)["priority"], json!(150));
    assert!(t.e.rig_state.get("_universes").is_none());
}
