//! The layered Studio, preview and delete-look tests from test/layers.test.js.
mod common;
use common::*;
use kgolx::config::LookDef;
use kgolx::engine::Opts;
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
fn preview_is_refused_on_air_without_override() {
    let mut t = T::with(layers());
    t.e.set_on_air("main", true, &o()).unwrap();
    let d = def(json!({"channels": {"1/1": 25}}));
    assert_eq!(t.e.set_preview("main", Some(&d), &Opts::new("panel"), None).unwrap()["refused"], json!("on-air lockout"));
    assert_eq!(t.e.set_preview("main", Some(&d), &Opts::new("panel").with_override(true), None).unwrap()["ok"], json!(true));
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
