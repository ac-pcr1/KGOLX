//! Palettes in looks, checked against the Node build's output for the same looks, and the Setup edits
//! (patch, groups, palettes) as test/rig.test.js checks them on the Node build.
mod common;
use common::*;
use studio_lx::config::LookDef;
use serde_json::{json, Value};

fn kgo_with_test_palettes() -> T {
    let mut v = station("kgo");
    let m = v["spaces"].as_array_mut().unwrap().iter_mut().find(|s| s["id"] == "main").unwrap();
    m["palettes"]["cp"]["990"] = json!({"label": "test red", "all": {"Red": 100, "Green": 0, "Blue": 0}});
    m["palettes"]["ip"]["990"] = json!({"label": "half", "level": 50});
    T::with(v)
}
fn render(t: &mut T, name: &str, def: Value) -> Vec<u8> {
    let d: LookDef = serde_json::from_value(def).unwrap();
    t.e.save_look("main", name, &d, "test", "").unwrap();
    t.e.render_look("main", name).unwrap()[&2][..15].to_vec()
}

#[test]
fn palettes_play_in_looks_like_the_node_build() {
    let mut t = kgo_with_test_palettes();
    // AD Keys are virtual-intensity RGB fixtures: a colour palette scales by the group level
    assert_eq!(render(&mut t, "pt_a", json!({"groups": {"ad_keys": 50}, "palettes": {"ad_keys": {"cp": "990"}}})), vec![128, 0, 0, 0, 0, 128, 0, 0, 0, 0, 128, 0, 0, 0, 0]);
    // an intensity palette on fixture channels 101-102 only
    assert_eq!(render(&mut t, "pt_b", json!({"groups": {"ad_keys": 80}, "palettes": {"fx:101-102": {"ip": "990"}}})), vec![128, 128, 128, 0, 0, 128, 128, 128, 0, 0, 204, 204, 204, 0, 0]);
    // a palette imported from Eos (per-fixture values)
    assert_eq!(render(&mut t, "pt_c", json!({"groups": {"ad_keys": 50}, "palettes": {"ad_keys": {"cp": "901"}}})), vec![128, 128, 128, 195, 128, 128, 128, 128, 195, 128, 128, 128, 128, 195, 128]);
    assert_eq!(render(&mut t, "pt_d", json!({"groups": {"ad_keys": 40}})), vec![102, 102, 102, 0, 0, 102, 102, 102, 0, 0, 102, 102, 102, 0, 0]);
    // the look keeps its palette references, and a palette nobody has is skipped
    assert_eq!(t.e.look_def("main", "pt_a").unwrap().palettes, Some(json!({"ad_keys": {"cp": "990"}})));
    assert_eq!(render(&mut t, "pt_e", json!({"groups": {"ad_keys": 40}, "palettes": {"ad_keys": {"cp": "12345"}}})), vec![102, 102, 102, 0, 0, 102, 102, 102, 0, 0, 102, 102, 102, 0, 0]);
}

#[test]
fn edited_rig_from_the_node_build_is_played_and_passed_on() {
    let mut t = kgo_with_test_palettes();
    render(&mut t, "pt_a", json!({"groups": {"ad_keys": 50}, "palettes": {"ad_keys": {"cp": "990"}}}));
    // rig.json as the Node build writes it: the edited space's whole rig; here CP 990 is changed to blue
    let mut main = t.e.station_rig["main"].clone();
    main["palettes"]["cp"]["990"] = json!({"label": "test blue", "all": {"Red": 0, "Green": 0, "Blue": 100}});
    let rig = json!({"main": {"fixtures": main["fixtures"], "fixtureTypes": main["fixtureTypes"], "groups": main["groups"], "palettes": main["palettes"], "at": "now", "by": "test"}});
    let tag = t.e.looks_tag.clone();
    t.e.load_rig(&rig);
    assert_ne!(t.e.looks_tag, tag, "the peer sees the rig changed");
    assert_eq!(t.e.render_look("main", "pt_a").unwrap()[&2][..5].to_vec(), vec![0, 0, 128, 0, 0]);
    // a peer copy takes it from the snapshot, and writes rig.json
    let snap = t.e.export_state(true);
    assert_eq!(snap["rig"]["main"]["by"], "test");
    let mut b = kgo_with_test_palettes();
    b.e.import_state(&snap, false);
    assert!(b.e.rig_dirty);
    assert_eq!(b.e.render_look("main", "pt_a").unwrap()[&2][..5].to_vec(), vec![0, 0, 128, 0, 0]);
    // reset (an empty rig) goes back to the station file
    t.e.load_rig(&json!({}));
    assert_eq!(t.e.render_look("main", "pt_a").unwrap()[&2][..5].to_vec(), vec![128, 0, 0, 0, 0]);
}

// ---------- Setup edits ----------
fn make() -> T {
    let mut t = T::new("kgo");
    t.e.library = studio_lx::rigedit::load_library(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/fixtures"), "config/fixtures");
    t
}
fn edit(t: &mut T, space: &str, action: &str, a: Value) -> Result<Value, String> { t.e.edit_rig(space, action, &a, "test", false) }

#[test]
fn channel_lists_and_specs() {
    use studio_lx::rigedit::{parse_list, spec, slug_name};
    assert_eq!(parse_list(Some(&json!("101-103, 205"))).unwrap(), vec![101, 102, 103, 205]);
    assert_eq!(parse_list(Some(&json!("1-thru3"))).unwrap(), vec![1, 2, 3]);
    assert_eq!(spec(&[5, 1, 2, 3, 9]), "1-3,5,9");
    assert!(parse_list(Some(&json!("abc"))).is_err());
    assert_eq!(slug_name("  Key Lights (L)! "), "key_lights_l");
}

#[test]
fn the_eos_show_brings_its_palettes_and_the_library_profiles_are_unconfirmed() {
    let t = make();
    let st = t.e.rig_view("main").unwrap();
    assert!(st["palettes"]["ip"].as_object().unwrap().len() > 5 && st["palettes"]["cp"].as_object().unwrap().len() > 5 && st["palettes"]["pr"].is_object());
    assert!(st["palettes"].get("fp").is_none() && st["palettes"].get("bp").is_none(), "no focus or beam palettes for KGO");
    assert_eq!(st["profiles"]["fluotec_studioled_2ch"]["unconfirmed"], true);
    assert!(st["profiles"].get("fluotec_c200q_ext").is_none(), "a profile with no known channel layout is not offered");
    assert_eq!(st["paletteKinds"]["ip"]["short"], "IP");
}

#[test]
fn patch_an_unconfirmed_profile_group_it_record_palettes_and_play_them() {
    let mut t = make();
    let add = edit(&mut t, "greenscreen", "addFixture", json!({"channel": 1, "type": "fluotec_studioled_2ch", "universe": 5, "address": 101, "label": "Key L"})).unwrap();
    assert!(add["message"].as_str().unwrap().contains("UNCONFIRMED"), "{}", add);
    assert_eq!(t.e.rig_view("greenscreen").unwrap()["fixtureTypes"]["fluotec_studioled_2ch"]["unconfirmed"], true);
    edit(&mut t, "greenscreen", "createGroup", json!({"label": "Keys", "channels": "1"})).unwrap();
    assert_eq!(t.e.spaces["greenscreen"].groups["keys"].ch, vec![101], "the group holds the intensity address");
    edit(&mut t, "greenscreen", "savePalette", json!({"kind": "cp", "id": "1", "label": "5600", "all": {"Color_Temperature": 100}})).unwrap();
    edit(&mut t, "greenscreen", "savePalette", json!({"kind": "ip", "id": "1", "label": "Key", "level": 80})).unwrap();
    let d: LookDef = serde_json::from_value(json!({"label": "K", "groups": {}, "palettes": {"keys": {"ip": "1", "cp": "1"}}})).unwrap();
    t.e.save_look("greenscreen", "k", &d, "test", "").unwrap();
    let u = t.e.render_look("greenscreen", "k").unwrap()[&5].clone();
    assert_eq!((u[100], u[101]), (204, 255));
    // change the palette: the look follows
    edit(&mut t, "greenscreen", "savePalette", json!({"kind": "ip", "id": "1", "level": 40})).unwrap();
    assert_eq!(t.e.render_look("greenscreen", "k").unwrap()[&5][100], 102);
}

#[test]
fn a_group_stays_on_one_universe_and_groups_the_space_depends_on_cannot_be_deleted() {
    let mut t = make();
    edit(&mut t, "main", "createGroup", json!({"label": "Mixed"})).unwrap();
    assert!(edit(&mut t, "main", "assign", json!({"group": "mixed", "channels": "101, 3016"})).unwrap_err().contains("one universe"));
    assert!(edit(&mut t, "main", "deleteGroup", json!({"group": "work_lights"})).unwrap_err().contains("work light group"));
    assert!(edit(&mut t, "main", "addFixture", json!({"channel": 101, "type": "51594", "universe": 4, "address": 510})).unwrap_err().contains("already patched"));
}

#[test]
fn deleting_a_fixture_takes_it_out_of_its_groups_and_its_levels_out_of_the_looks() {
    let mut t = make();
    let before = t.e.look_def("main", "am").unwrap().channels.as_ref().unwrap()["2/1"];
    assert!(before > 0.0);
    let chk = edit(&mut t, "main", "deleteFixture", json!({"channel": 101, "check": true})).unwrap();
    assert!(chk["groups"].as_array().unwrap().contains(&json!("ad_keys")) && chk["looks"].as_array().unwrap().iter().any(|l| l["look"] == "am"));
    assert!(t.e.rig_view("main").unwrap()["fixtures"].as_array().unwrap().iter().any(|f| f[0] == 101), "a check changes nothing");
    edit(&mut t, "main", "deleteFixture", json!({"channel": 101})).unwrap();
    assert!(!t.e.spaces["main"].groups["ad_keys"].ch.contains(&1));
    assert!(t.e.look_def("main", "am").unwrap().channels.as_ref().unwrap().get("2/1").is_none());
    let h = t.e.history("main", "am").unwrap();
    assert_eq!(h["versions"].as_array().unwrap().last().unwrap()["note"], "Channel 101 deleted from the patch");
}

#[test]
fn rig_edits_follow_the_on_air_lockout_and_the_peer_copy_gets_them() {
    let mut a = make();
    let mut b = make();
    a.e.set_on_air("main", true, &o("panel")).unwrap();
    let r = edit(&mut a, "main", "addFixture", json!({"channel": 9200, "type": "51594", "universe": 4, "address": 511})).unwrap();
    assert_eq!(r["refused"], "on-air lockout");
    assert_eq!(a.e.edit_rig("main", "addFixture", &json!({"channel": 9200, "type": "51594", "universe": 4, "address": 511}), "test", true).unwrap()["ok"], true);
    assert!(a.e.rig_dirty, "rig.json is written");
    assert_ne!(a.e.looks_tag, b.e.looks_tag);
    b.e.import_state(&a.e.export_state(true), false);
    assert_eq!(a.e.looks_tag, b.e.looks_tag);
    assert!(b.e.rig_view("main").unwrap()["fixtures"].as_array().unwrap().iter().any(|f| f[0] == 9200));
    // the group edit that only renames is allowed on air
    assert_eq!(edit(&mut a, "main", "editGroup", json!({"group": "ad_keys", "label": "AD keys"})).unwrap()["ok"], true);
    // reset goes back to the station file
    a.e.edit_rig("main", "reset", &json!({}), "test", true).unwrap();
    assert!(!a.e.rig_view("main").unwrap()["fixtures"].as_array().unwrap().iter().any(|f| f[0] == 9200));
    assert_eq!(a.e.rig_view("main").unwrap()["edited"], false);
}

#[test]
fn a_saved_rig_loads_on_restart() {
    let mut a = make();
    edit(&mut a, "main", "createGroup", json!({"label": "Saved group", "channels": "101-103"})).unwrap();
    let saved = Value::Object(a.e.rig_state.clone());
    let mut b = make();
    b.e.load_rig(&saved);
    assert_eq!(b.e.spaces["main"].groups["saved_group"].ch, a.e.spaces["main"].groups["saved_group"].ch);
    assert_eq!(b.e.rig_view("main").unwrap()["edited"], true);
}

#[test]
fn the_patch_grid_places_a_batch_at_its_planned_addresses_all_or_nothing() {
    let mut t = make();
    let st = t.e.rig_view("greenscreen").unwrap();
    let others = st["others"].as_array().unwrap();
    assert!(!others.is_empty() && others.iter().all(|o| o["space"].is_string() && o["u"].is_number() && o["addr"].is_number() && o["n"].as_f64().unwrap() >= 1.0));
    let r = edit(&mut t, "greenscreen", "addFixture", json!({"channel": 10, "type": "fluotec_studioled_2ch", "universe": 5, "addresses": [1, 3, 20], "label": "Fill"})).unwrap();
    assert_eq!(r["added"], json!([10, 11, 12]));
    let fx = t.e.rig_view("greenscreen").unwrap()["fixtures"].clone();
    assert_eq!(fx.as_array().unwrap().iter().filter(|f| (10..=12).contains(&f[0].as_i64().unwrap())).map(|f| f[3].clone()).collect::<Vec<_>>(), vec![json!(1), json!(3), json!(20)]);
    assert!(r["message"].as_str().unwrap().contains("5/1, 3, 20"));
    assert!(edit(&mut t, "greenscreen", "addFixture", json!({"channel": 20, "type": "fluotec_studioled_2ch", "universe": 5, "addresses": [40, 21]})).unwrap_err().contains("already used"));
    assert!(!t.e.rig_view("greenscreen").unwrap()["fixtures"].as_array().unwrap().iter().any(|f| f[0] == 20), "nothing from a refused batch stays");
    assert!(edit(&mut t, "greenscreen", "addFixture", json!({"channel": 30, "type": "fluotec_studioled_2ch", "universe": 5, "addresses": [600]})).unwrap_err().contains("1 to 512"));
}

#[test]
fn moving_a_fixture_takes_its_groups_along_and_palettes_need_values() {
    let mut t = make();
    edit(&mut t, "greenscreen", "addFixture", json!({"channel": 1, "type": "fluotec_studioled_2ch", "universe": 5, "address": 101})).unwrap();
    edit(&mut t, "greenscreen", "createGroup", json!({"label": "Keys", "channels": "1"})).unwrap();
    edit(&mut t, "greenscreen", "editFixture", json!({"channel": 1, "address": 201})).unwrap();
    assert_eq!(t.e.spaces["greenscreen"].groups["keys"].ch, vec![201]);
    assert_eq!(edit(&mut t, "greenscreen", "unassign", json!({"group": "keys", "channels": "1"})).unwrap()["message"], "Took 1 out of Keys");
    assert!(t.e.spaces["greenscreen"].groups["keys"].ch.is_empty());
    assert_eq!(edit(&mut t, "greenscreen", "savePalette", json!({"kind": "ip"})).unwrap_err(), "An intensity palette needs a level");
    assert_eq!(edit(&mut t, "greenscreen", "savePalette", json!({"kind": "cp", "all": {"Red": ""}})).unwrap_err(), "A colour palette needs at least one colour value");
    assert_eq!(edit(&mut t, "greenscreen", "savePalette", json!({"kind": "zz"})).unwrap_err(), "Palette kind is ip, cp or pr");
    let p = edit(&mut t, "greenscreen", "savePalette", json!({"kind": "ip", "level": 150})).unwrap();
    assert_eq!(t.e.rig_view("greenscreen").unwrap()["palettes"]["ip"][p["id"].as_str().unwrap()]["level"], 100);
    let del = edit(&mut t, "greenscreen", "deletePalette", json!({"kind": "ip", "id": p["id"], "check": true})).unwrap();
    assert_eq!(del["check"], true);
    assert!(edit(&mut t, "greenscreen", "bogus", json!({})).unwrap_err().contains("Unknown rig edit"));
}
