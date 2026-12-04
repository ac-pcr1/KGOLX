//! TSL UMD out (src/tsl.rs) and the trigger-to-look log: the same checks as test/tsl.test.js.
mod common;
use common::*;
use serde_json::{json, Value};
use studio_lx::commands::exec;
use studio_lx::tsl::{encode_v31, encode_v5, norm_tsl, umd_for, wrap_v5_tcp, TslOut, AMBER, GREEN, OFF, RED};
use std::net::UdpSocket;
use std::time::Duration;

fn s() -> Value { json!({"name": "Studio", "look": "night", "lookLabel": "Night + ATG", "onAir": true, "panic": false, "chase": null}) }
fn with(k: &str, v: Value) -> Value { let mut x = s(); x[k] = v; x }
fn layers() -> Value {
    let p = format!("{}/../test/fixtures/layers-station.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}
const NONE: Value = Value::Null;

#[test]
fn a_space_shows_its_live_look_red_on_air_green_live_amber_work_light() {
    let u = umd_for(&s(), &NONE);
    assert_eq!(u.text, "STUDIO: NIGHT + ATG");
    assert_eq!((u.left, u.right, u.text_tally), (RED, GREEN, RED));
    assert_eq!(umd_for(&with("panic", json!(true)), &NONE).text, "STUDIO: WORK LIGHT");
    assert_eq!(umd_for(&with("panic", json!(true)), &NONE).right, AMBER);
    let mut off = s(); off["look"] = json!("off"); off["onAir"] = json!(false);
    assert_eq!(umd_for(&off, &NONE).text, "STUDIO: OFF");
    assert_eq!(umd_for(&off, &NONE).right, OFF);
    assert_eq!(umd_for(&with("chase", json!({"label": "Niners"})), &NONE).text, "STUDIO: FX NINERS");
    assert_eq!(umd_for(&s(), &json!({"label": "STB"})).text, "STB: NIGHT + ATG");
}

#[test]
fn tsl_31_is_18_bytes_with_address_tallies_and_16_characters() {
    let b = encode_v31(5, &umd_for(&s(), &NONE), 3);
    assert_eq!(b.len(), 18);
    assert_eq!(b[0], 0x85);
    assert_eq!(b[1], 0b110011); // tally 1 on air, tally 2 live, full brightness
    assert_eq!(String::from_utf8_lossy(&b[2..]), "STUDIO: NIGHT + ");
    assert_eq!(encode_v31(200, &umd_for(&s(), &NONE), 3)[0], 0x80 + 126);
}

#[test]
fn tsl_5_has_length_utf16_text_index_screen_and_tally_bits_and_dle_stuffing_over_tcp() {
    let p = encode_v5(12, &umd_for(&s(), &NONE), 2, 3);
    let u16at = |i: usize| u16::from_le_bytes([p[i], p[i + 1]]);
    assert_eq!(u16at(0) as usize, p.len() - 2);
    assert_eq!(p[2], 0); // version
    assert_eq!(p[3] & 1, 1); // UTF-16
    assert_eq!(u16at(4), 2); // screen
    assert_eq!(u16at(6), 12); // index
    let ctl = u16at(8);
    assert_eq!((ctl & 3, (ctl >> 2) & 3, (ctl >> 4) & 3, (ctl >> 6) & 3), (GREEN as u16, RED as u16, RED as u16, 3));
    let n = u16at(10) as usize;
    let text: Vec<u16> = p[12..12 + n].chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    assert_eq!(String::from_utf16(&text).unwrap(), "STUDIO: NIGHT + ATG");
    assert_eq!(wrap_v5_tcp(&[1, 0xfe, 2]), vec![0xfe, 0x02, 1, 0xfe, 0xfe, 2]);
}

#[test]
fn destinations_station_default_setup_override_checked_and_back() {
    let mut cfg = layers();
    cfg["spaces"][0]["tsl"] = json!({"host": "10.0.0.9", "port": 4003, "index": 3});
    let mut t = T::with(cfg);
    let mut want = norm_tsl(&json!({"host": "10.0.0.9", "port": 4003, "index": 3}));
    want["from"] = json!("station");
    assert_eq!(t.e.tsl_config("main"), Some(want));
    let r = t.e.set_tsl("main", Some(&json!({"protocol": "tcp", "host": "mv-pcr1", "port": 8900, "version": "5", "index": 40, "screen": 1})), "Programmer").unwrap();
    assert_eq!(r["ok"], true);
    let c = t.e.tsl_config("main").unwrap();
    assert_eq!((c["from"].as_str(), c["version"].as_str()), (Some("setup"), Some("5")));
    assert_eq!(t.e.rig_state["_tsl"]["main"]["host"], "mv-pcr1");
    assert!(t.e.set_tsl("main", Some(&json!({"host": "x", "port": 4003, "index": 127})), "P").unwrap_err().contains("0 to 126"));
    assert!(t.e.set_tsl("main", Some(&json!({"host": "bad host!", "port": 4003})), "P").unwrap_err().contains("host"));
    t.e.set_tsl("main", None, "P").unwrap();
    assert_eq!(t.e.tsl_config("main").unwrap()["from"], "station");
    assert!(!t.e.rig_state.contains_key("_tsl"));
}

#[test]
fn the_tally_goes_out_over_udp_when_the_look_changes() {
    let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
    sock.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
    let port = sock.local_addr().unwrap().port();
    let mut out = TslOut::new();
    let c = norm_tsl(&json!({"protocol": "udp", "host": "127.0.0.1", "port": port, "version": "3.1", "index": 1}));
    out.send(&[("main".into(), c.clone(), umd_for(&s(), &NONE))], false);
    out.send(&[("main".into(), c.clone(), umd_for(&s(), &NONE))], false); // unchanged: not sent again until the refresh
    out.send(&[("main".into(), c.clone(), umd_for(&with("lookLabel", json!("Morning")), &NONE))], false);
    let mut got = vec![];
    let mut b = [0u8; 64];
    while let Ok(n) = sock.recv(&mut b) { got.push(b[..n].to_vec()); }
    assert_eq!(got.len(), 2);
    assert_eq!(String::from_utf8_lossy(&got[1][2..]).trim(), "STUDIO: MORNING");
    assert_eq!(out.status.len(), 1);
}

#[test]
fn trigger_to_look_log_each_input_with_what_it_fired_or_why_it_was_refused() {
    let mut t = T::with(layers());
    let trig = json!({"rosstalk": {"GPI 7": {"space": "main", "look": "am"}}, "closures": {"2": {"space": "main", "look": "night"}}});
    exec(&mut t.e, &trig, &json!({"op": "rosstalk", "text": "GPI 7", "source": "rosstalk", "by": "rosstalk 10.1.1.5"})).unwrap();
    exec(&mut t.e, &trig, &json!({"op": "closure", "n": 2, "state": "close", "source": "closure", "by": "closure 10.1.1.6"})).unwrap();
    let _ = exec(&mut t.e, &trig, &json!({"op": "rosstalk", "text": "NOPE", "source": "rosstalk"}));
    exec(&mut t.e, &trig, &json!({"op": "onair", "space": "main", "on": true, "source": "panel", "by": "panel"})).unwrap();
    exec(&mut t.e, &trig, &json!({"op": "fire", "space": "main", "look": "am", "source": "companion", "by": "deck 1"})).unwrap();
    exec(&mut t.e, &trig, &json!({"op": "saveLook", "space": "main", "look": "x", "def": {"groups": {}}})).unwrap(); // an edit, not a trigger
    let l = t.e.triggers(10, None);
    assert_eq!(l.len(), 5);
    let (comp, air, nope, clo, gpi) = (&l[0], &l[1], &l[2], &l[3], &l[4]);
    let texts = |e: &Value| e["did"].as_array().unwrap().iter().map(|d| d["text"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(gpi["input"], "RossTalk \"GPI 7\""); assert_eq!(gpi["by"], "rosstalk 10.1.1.5"); assert_eq!(gpi["ok"], true);
    assert_eq!(texts(gpi), vec!["Studio: Morning"]);
    assert_eq!(clo["input"], "Closure 2 close"); assert_eq!(texts(clo), vec!["Studio: Night"]);
    assert_eq!(nope["ok"], false); assert_eq!(nope["did"][0]["kind"], "unmapped");
    assert_eq!(air["did"][0]["text"], "Studio: on air");
    assert_eq!(comp["source"], "companion"); assert_eq!(comp["ok"], false);
    assert!(comp["did"][0]["text"].as_str().unwrap().contains("refused (on-air lockout)"), "{}", comp);
    assert_eq!(comp["input"], "Companion fire am (main)");
    assert_eq!(t.e.triggers(10, Some("closure")).len(), 1);
    // each trigger also lands in the event log, summarised
    assert!(t.logged("trigger").iter().any(|x| x["did"] == "Studio: Morning"));
}
