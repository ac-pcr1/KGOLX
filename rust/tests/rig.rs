//! Palettes in looks, checked against the Node build's output for the same looks (test/rig.test.js has the editing).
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
