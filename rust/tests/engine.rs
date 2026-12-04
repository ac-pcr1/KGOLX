//! The engine tests from test/engine.test.js, on the same KGO station file.
mod common;
use common::*;
use studio_lx::engine::{lux_to_level, parse_channel_str, Engine, SensorMode};
use studio_lx::triggers::{handle_closure, handle_rosstalk};
use serde_json::json;
use std::collections::BTreeMap;

#[test]
fn channel_lists_parse_ranges_and_steps() {
    assert_eq!(parse_channel_str("1-7/2").unwrap(), vec![1, 3, 5, 7]);
    assert_eq!(parse_channel_str("3,5-6").unwrap(), vec![3, 5, 6]);
    assert!(parse_channel_str("0-3").is_err());
}

#[test]
fn rosstalk_trigger_fades_main_studio() {
    let mut t = T::with(fixture());
    let tr = t.triggers();
    handle_rosstalk(&mut t.e, &tr, "macro on STUDIO_A-AM", "rosstalk").unwrap().unwrap();
    t.adv(1500.0);
    assert!((t.ch(2, 1) as i32 - r(85.0 * 2.55 / 2.0) as i32).abs() <= 1);
    t.adv(2000.0);
    assert_eq!(t.ch(2, 1), r(85.0 * 2.55));
    assert_eq!(t.ch(2, 17), r(60.0 * 2.55));
    assert_eq!(t.ch(3, 25), 255);
    assert_eq!(t.e.outputs()[&2].priority, 150);
}

#[test]
fn on_air_lockout() {
    let mut t = T::with(fixture());
    let tr = t.triggers();
    t.e.set_on_air("main", true, &o("api")).unwrap();
    let res = t.e.fire("main", "night", &o("panel"), None).unwrap();
    assert_eq!(res["ok"], false);
    assert_eq!(res["refused"], "on-air lockout");
    assert_eq!(t.e.fire("main", "night", &o("companion"), None).unwrap()["ok"], false);
    assert_eq!(handle_rosstalk(&mut t.e, &tr, "GPI 2", "rosstalk").unwrap().unwrap()["ok"], true);
    assert_eq!(t.e.fire("main", "am", &o("panel").with_override(true), None).unwrap()["ok"], true);
    assert!(!t.logged("refused").is_empty());
    assert!(t.logged("fire").iter().any(|x| x["override"] == true));
}

#[test]
fn work_light_and_release() {
    let mut t = T::with(fixture());
    t.e.fire("main", "am", &o("api"), Some(0.0)).unwrap();
    t.e.panic("all", &o("api")).unwrap();
    assert_eq!(t.e.outputs()[&1].priority, 200);
    assert_eq!(t.ch(1, 1), 255);
    assert_eq!(t.ch(2, 1), 0);
    t.e.release("all", &o("api")).unwrap();
    t.adv(3500.0);
    assert_eq!(t.e.outputs()[&2].priority, 150);
    assert_eq!(t.ch(2, 1), r(85.0 * 2.55));
}

#[test]
fn timed_shutoff() {
    let mut t = T::with(fixture());
    t.e.fire("interview", "standard", &o("api"), Some(0.0)).unwrap();
    t.adv(84.0 * 60000.0);
    assert!(t.logged("shutoff-warning").is_empty());
    t.adv(2.0 * 60000.0);
    assert!(t.logged("shutoff-warning").iter().any(|x| x["space"] == "interview"));
    t.e.touch("interview", &o("api")).unwrap();
    t.adv(10.0 * 60000.0);
    assert_eq!(t.e.space("interview").unwrap().look.as_deref(), Some("standard"));
    t.adv(80.0 * 60000.0 + 6000.0);
    assert_eq!(t.e.space("interview").unwrap().look.as_deref(), Some("off"));
    t.adv(6000.0);
    assert_eq!(t.ch(6, 1), 0);
}

#[test]
fn timed_shutoff_never_on_air() {
    let mut t = T::with(fixture());
    t.e.fire("interview", "standard", &o("api"), Some(0.0)).unwrap();
    t.e.set_on_air("interview", true, &o("api")).unwrap();
    t.adv(200.0 * 60000.0);
    assert_eq!(t.e.space("interview").unwrap().look.as_deref(), Some("standard"));
}

fn level(t: &T) -> f64 { t.e.space("rooftop").unwrap().sensor.as_ref().unwrap().level.unwrap() }

#[test]
fn rooftop_sensor_blends_presets() {
    let mut t = T::with(fixture());
    let curve = t.e.space("rooftop").unwrap().cfg.sensor.as_ref().unwrap().curve.clone();
    assert_eq!(lux_to_level(&curve, 0.0).round(), 25.0);
    t.e.sensor_reading("rooftop", 2000.0).unwrap();
    t.e.set_sensor_mode("rooftop", &SensorMode { auto: Some(true), ..Default::default() }, &o("api")).unwrap();
    t.adv(2000.0);
    assert!((level(&t) - 65.0).abs() < 0.5, "level {}", level(&t));
    assert!((t.ch(7, 1) as i32 - r(65.0 * 2.55) as i32).abs() <= 1);
    t.e.set_sensor_mode("rooftop", &SensorMode { trim: Some(10.0), ..Default::default() }, &o("api")).unwrap();
    t.adv(2000.0);
    assert!((t.ch(7, 1) as i32 - r(75.0 * 2.55) as i32).abs() <= 1);
    t.e.set_sensor_mode("rooftop", &SensorMode { trim: Some(0.0), floor: Some(30.0), ..Default::default() }, &o("api")).unwrap();
    t.e.sensor_reading("rooftop", 0.0).unwrap();
    for _ in 0..20 { t.adv(60000.0); }
    assert!((level(&t) - 30.0).abs() < 0.5);
}

#[test]
fn rooftop_sensor_smoothing_and_hold() {
    let mut t = T::with(fixture());
    t.e.sensor_reading("rooftop", 10000.0).unwrap();
    t.e.set_sensor_mode("rooftop", &SensorMode { auto: Some(true), ..Default::default() }, &o("api")).unwrap();
    t.adv(1000.0);
    let before = level(&t);
    t.e.sensor_reading("rooftop", 200.0).unwrap();
    t.adv(5000.0);
    assert!(before - level(&t) < 5.0);
    t.e.set_sensor_mode("rooftop", &SensorMode { hold: Some(true), ..Default::default() }, &o("api")).unwrap();
    let held = level(&t);
    for _ in 0..10 { t.adv(60000.0); }
    assert_eq!(level(&t), held);
}

#[test]
fn green_screen_trims() {
    let mut t = T::with(fixture());
    t.e.fire("greenscreen", "standard", &o("api"), Some(0.0)).unwrap();
    t.e.set_trim("greenscreen", "backing", 20.0, &o("api")).unwrap();
    t.adv(500.0);
    assert_eq!(t.ch(5, 1), r(70.0 * 1.2 * 2.55));
    assert_eq!(t.ch(5, 13), r(80.0 * 2.55));
    assert!(t.e.set_trim("greenscreen", "nope", 5.0, &o("api")).is_err());
}

#[test]
fn color_temperature() {
    let mut t = T::with(fixture());
    t.e.fire("main", "am", &o("api"), Some(0.0)).unwrap();
    t.e.fire("greenscreen", "standard", &o("api"), Some(0.0)).unwrap();
    t.e.set_cct_all(3200.0, &o("api")).unwrap();
    t.adv(1500.0);
    assert_eq!(t.ch(2, 2), r((3200.0 - 2700.0) / (6500.0 - 2700.0) * 255.0));
    assert_eq!(t.ch(5, 31), 0);
    assert_eq!(t.e.space("main").unwrap().cct, Some(3200.0));
}

#[test]
fn flashcams_have_their_own_universes() {
    let mut t = T::with(fixture());
    t.e.fire("flashcam1", "on", &o("api"), Some(0.0)).unwrap();
    t.e.fire("flashcam3", "work", &o("api"), Some(0.0)).unwrap();
    assert_eq!(t.ch(8, 1), r(80.0 * 2.55));
    assert_eq!(t.ch(10, 1), 255);
    assert_eq!(t.ch(9, 1), 0);
    assert_eq!(t.e.outputs().keys().copied().collect::<Vec<_>>(), (1..=11).collect::<Vec<u16>>());
}

#[test]
fn group_universe_override() {
    let mut c = station("kgo");
    c["spaces"][1]["groups"]["key"]["u"] = json!(20);
    let e = Engine::new(&cfg(&c), Box::new(|| 0.0), None).unwrap();
    assert_eq!(e.space("greenscreen").unwrap().groups["key"].u, 20);
    assert_eq!(e.space("greenscreen").unwrap().groups["backing"].u, 5);
    c["spaces"][1].as_object_mut().unwrap().remove("universe");
    let err = Engine::new(&cfg(&c), Box::new(|| 0.0), None).err().unwrap();
    assert!(err.contains("no valid universe"), "{}", err);
}

#[test]
fn closures_close_and_open() {
    let mut t = T::with(fixture());
    let tr = t.triggers();
    handle_closure(&mut t.e, &tr, 2, "close", "closure").unwrap();
    assert_eq!(t.e.space("flashcam1").unwrap().look.as_deref(), Some("on"));
    handle_closure(&mut t.e, &tr, 2, "open", "closure").unwrap();
    assert_eq!(t.e.space("flashcam1").unwrap().look.as_deref(), Some("off"));
    handle_closure(&mut t.e, &tr, 1, "close", "closure").unwrap();
    assert!(t.e.space("main").unwrap().on_air);
}

#[test]
fn save_and_rollback() {
    let mut t = T::with(fixture());
    t.e.fire("interview", "standard", &o("api"), Some(0.0)).unwrap();
    let def = serde_json::from_value(json!({"groups": {"key": 40}})).unwrap();
    t.e.save_look("interview", "standard", &def, "AC", "").unwrap();
    t.adv(1500.0);
    assert_eq!(t.ch(6, 1), r(40.0 * 2.55));
    let res = t.e.rollback("interview", "standard", 1.0, "AC").unwrap();
    assert_eq!(res["version"], 3);
    t.adv(1500.0);
    assert_eq!(t.ch(6, 1), r(75.0 * 2.55));
    let h = t.e.history("interview", "standard").unwrap();
    assert_eq!(h["versions"].as_array().unwrap().iter().map(|v| v["v"].as_u64().unwrap()).collect::<Vec<_>>(), vec![1, 2, 3]);
    assert!(h["versions"][2]["note"].as_str().unwrap().contains("Rollback to v1"));
}

#[test]
fn capture_from_frames() {
    let mut t = T::with(fixture());
    let mut f = vec![0u8; 512];
    f[0] = 255; f[4] = 128;
    let mut frames = BTreeMap::new();
    frames.insert(6u16, f);
    assert_eq!(t.e.capture_look("interview", "fromeos", &frames, None, "AC", None).unwrap()["ok"], true);
    t.e.fire("interview", "fromeos", &o("api"), Some(0.0)).unwrap();
    t.adv(10.0);
    assert_eq!(t.ch(6, 1), 255);
    assert_eq!(t.ch(6, 5), 128);
    assert!(t.e.capture_look("interview", "x", &BTreeMap::new(), None, "AC", None).is_err());
}

#[test]
fn output_priority_follows_role() {
    let mut t = T::with(fixture());
    t.e.fire("main", "am", &o("api"), Some(0.0)).unwrap();
    assert_eq!(t.e.outputs()[&2].priority, 150);
    t.e.output_role = "follower".into();
    assert_eq!(t.e.outputs()[&2].priority, 140);
    t.e.panic("main", &o("api")).unwrap();
    assert_eq!(t.e.outputs()[&2].priority, 190);
    t.e.output_role = "syncing".into();
    assert!(t.e.outputs().is_empty());
}

// ---------- hits ----------
#[test]
fn hit_chases_then_returns() {
    let mut t = T::with(fixture());
    let tr = t.triggers();
    t.e.fire("main", "night", &o("api"), Some(0.0)).unwrap();
    t.adv(10.0);
    assert_eq!(handle_rosstalk(&mut t.e, &tr, "macro on STUDIO_A-HIT1", "rosstalk").unwrap().unwrap()["ok"], true);
    t.adv(400.0);
    assert_eq!(t.ch(3, 1), 255);
    assert_eq!(t.ch(2, 1), r(80.0 * 2.55));
    t.adv(1000.0);
    assert_eq!(t.ch(3, 25), 255);
    assert_eq!(t.e.state()["spaces"][0]["chase"]["name"], "bigwin");
    t.adv(19000.0);
    assert!(t.logged("chase-stop").iter().any(|x| x["reason"] == "run time over"));
    t.adv(2500.0);
    assert_eq!(t.e.space("main").unwrap().look.as_deref(), Some("night"));
    assert_eq!(t.ch(3, 1), r(20.0 * 2.55));
}

#[test]
fn looping_hit_until_stopped() {
    let mut t = T::with(fixture());
    t.e.fire("main", "am", &o("api"), Some(0.0)).unwrap();
    t.e.fire_chase("main", "series", &o("panel"), None).unwrap();
    t.adv(120000.0);
    assert_eq!(t.e.space("main").unwrap().chase.as_ref().unwrap().name, "series");
    t.e.stop_chase("main", &o("panel"), "stopped").unwrap();
    t.adv(2500.0);
    assert!(t.e.space("main").unwrap().chase.is_none());
    assert_eq!(t.e.space("main").unwrap().look.as_deref(), Some("am"));
    assert_eq!(t.ch(3, 1), r(70.0 * 2.55));
}

#[test]
fn hits_obey_lockout_and_work_light() {
    let mut t = T::with(fixture());
    let tr = t.triggers();
    t.e.fire("main", "am", &o("api"), Some(0.0)).unwrap();
    t.e.set_on_air("main", true, &o("api")).unwrap();
    assert_eq!(t.e.fire_chase("main", "flash", &o("panel"), None).unwrap()["refused"], "on-air lockout");
    assert_eq!(t.e.fire_chase("main", "flash", &o("companion"), None).unwrap()["refused"], "on-air lockout");
    assert_eq!(handle_closure(&mut t.e, &tr, 5, "close", "closure").unwrap()["ok"], true);
    assert_eq!(t.e.stop_chase("main", &o("panel"), "stopped").unwrap()["refused"], "on-air lockout");
    t.e.panic("main", &o("api")).unwrap();
    assert!(t.e.space("main").unwrap().chase.is_none());
    assert!(t.logged("panic").iter().any(|x| !x["chasesStopped"].is_null()));
    assert_eq!(t.e.fire_chase("main", "flash", &o("rosstalk"), None).unwrap()["refused"], "work light");
    t.e.release("main", &o("api")).unwrap();
    t.e.fire_chase("main", "series", &o("rosstalk"), None).unwrap();
    t.e.fire("main", "night", &o("rosstalk"), None).unwrap();
    assert!(t.e.space("main").unwrap().chase.is_none());
    assert!(t.logged("chase-stop").iter().any(|x| x["reason"].as_str().unwrap().contains("look night")));
}

#[test]
fn hit_survives_snapshot() {
    let mut a = T::with(fixture());
    let mut b = T::with(fixture());
    a.e.fire("main", "night", &o("api"), Some(0.0)).unwrap();
    a.e.fire_chase("main", "superbowl", &o("rosstalk"), None).unwrap();
    a.adv(1600.0);
    b.clock.add(a.clock.get() - b.clock.get());
    let snap = a.e.export_state(true);
    b.e.import_state(&snap, true);
    for _ in 0..40 { a.adv(100.0); b.adv(100.0); }
    assert_eq!(b.e.space("main").unwrap().chase.as_ref().unwrap().step, a.e.space("main").unwrap().chase.as_ref().unwrap().step);
    assert_eq!(b.e.outputs()[&3].data.to_vec(), a.e.outputs()[&3].data.to_vec());
    for _ in 0..300 { a.adv(100.0); b.adv(100.0); }
    assert!(a.e.space("main").unwrap().chase.is_none());
    assert!(b.e.space("main").unwrap().chase.is_none());
    assert_eq!(b.e.space("main").unwrap().look.as_deref(), Some("night"));
}

#[test]
fn linked_spaces_follow() {
    let mut t = T::with(fixture());
    t.e.set_link("flashcam1", Some("flashcam2"), &o("api")).unwrap();
    t.e.fire("flashcam1", "on", &o("api"), Some(0.0)).unwrap();
    assert_eq!(t.e.space("flashcam2").unwrap().look.as_deref(), Some("on"));
}
