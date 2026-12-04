//! The real binary, over the network: the KFSN server test from test/station.test.js, an unknown station,
//! two Rust copies failing over, and a Rust copy paired with a Node copy (skipped when node is not installed).
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_studio-lx");
fn root() -> String { format!("{}/..", env!("CARGO_MANIFEST_DIR")) }

struct Proc(Child);
impl Drop for Proc { fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); } }

fn tmpdir(tag: &str) -> String {
    let d = std::env::temp_dir().join(format!("studio-lx-{}-{}-{}", tag, std::process::id(), Instant::now().elapsed().as_nanos()));
    std::fs::create_dir_all(&d).unwrap();
    d.display().to_string()
}
fn start(args: &[String]) -> Proc {
    Proc(Command::new(BIN).args(args).current_dir(root()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap())
}
fn wait_up(port: u16) {
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(10) {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() { return; }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("port {} never opened", port);
}
fn sleep(ms: u64) { std::thread::sleep(Duration::from_millis(ms)); }

/// One HTTP request; returns (status, body text).
fn http(port: u16, method: &str, path: &str, body: Option<Value>) -> (u16, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let b = body.map(|v| v.to_string()).unwrap_or_default();
    write!(s, "{} {} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", method, path, b.len(), b).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    let code = out.split_whitespace().nth(1).unwrap().parse().unwrap();
    let (head, mut body) = out.split_once("\r\n\r\n").map(|x| (x.0.to_lowercase(), x.1.to_string())).unwrap_or_default();
    if head.contains("transfer-encoding: chunked") {
        // the Node build answers in chunks
        let mut plain = String::new();
        let mut rest = body.as_str();
        while let Some((size, after)) = rest.split_once("\r\n") {
            let n = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
            if n == 0 { break; }
            plain.push_str(&after[..n]);
            rest = &after[n + 2..];
        }
        body = plain;
    }
    (code, body)
}
fn get(port: u16, path: &str) -> Value { serde_json::from_str(&http(port, "GET", path, None).1).unwrap() }
fn get_text(port: u16, path: &str) -> String { http(port, "GET", path, None).1 }
fn post(port: u16, path: &str, body: Value) -> Value { serde_json::from_str(&http(port, "POST", path, Some(body)).1).unwrap() }

/// A bare WebSocket client: handshake, then read server frames (unmasked) as JSON.
fn ws_messages(port: u16, until: impl Fn(&[Value]) -> bool) -> Vec<Value> {
    let s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut w = s.try_clone().unwrap();
    write!(w, "GET /ws HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n\r\n").unwrap();
    let mut r = BufReader::new(s);
    let mut line = String::new();
    r.read_line(&mut line).unwrap();
    assert!(line.contains("101"), "{}", line);
    loop { line.clear(); r.read_line(&mut line).unwrap(); if line.trim().is_empty() { break; } if line.to_lowercase().starts_with("sec-websocket-accept") { assert!(line.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")); } }
    let mut msgs = vec![];
    while !until(&msgs) {
        let mut h = [0u8; 2];
        r.read_exact(&mut h).unwrap();
        let mut len = (h[1] & 0x7f) as usize;
        if len == 126 { let mut b = [0u8; 2]; r.read_exact(&mut b).unwrap(); len = u16::from_be_bytes(b) as usize; }
        else if len == 127 { let mut b = [0u8; 8]; r.read_exact(&mut b).unwrap(); len = u64::from_be_bytes(b) as usize; }
        let mut p = vec![0u8; len];
        r.read_exact(&mut p).unwrap();
        if h[0] & 0x0f == 1 { msgs.push(serde_json::from_slice(&p).unwrap()); }
    }
    msgs
}

#[test]
fn kfsn_server_tabs_companion_rosstalk_feed() {
    let dir = tmpdir("k");
    let p = 18580;
    let mut child = start(&["--station=kfsn".into(), format!("--port={}", p), format!("--rosstalk={}", p + 1), format!("--closures={}", p + 2), format!("--data={}", dir), "--no-sacn".into(), "--sim".into()]);
    let mut first = String::new();
    BufReader::new(child.0.stdout.take().unwrap()).read_line(&mut first).unwrap();
    assert!(first.starts_with("KFSN LX ") && first.contains("station KFSN ABC30 Fresno"), "{}", first);
    wait_up(p);
    let st = get(p, "/api/state");
    assert_eq!(st["station"]["id"], "kfsn");
    assert_eq!(st["spaces"].as_array().unwrap().iter().map(|s| s["id"].clone()).collect::<Vec<_>>(), vec![json!("main"), json!("flashcam1")]);
    assert_eq!(st["spaces"][0]["look"], "am", "simulation start comes from the station file");
    assert_eq!(st["panel"]["tabs"].as_array().unwrap().iter().map(|t| t["label"].clone()).collect::<Vec<_>>(), vec![json!("Main Studio"), json!("FlashCam")]);
    // Companion: no space given means the station's hit space
    assert_eq!(get(p, "/api/chase?chase=flash")["ok"], true);
    let t = get_text(p, "/api/companion/main");
    assert!(t.starts_with("FX: Flash · ") && t.ends_with('s'), "{}", t);
    get(p, "/api/chase/stop");
    // Stream Deck Studio dials: KFSN Studio walks talent then scenic; push fires the pointer.
    get(p, "/api/fire?space=main&look=am");
    assert_eq!(get_text(p, "/api/dial?dial=studio&step=1"), "Midday");
    assert_eq!(get_text(p, "/api/dial?dial=studio&step=-2"), "Breaking news");
    assert_eq!(get_text(p, "/api/companion-dial/studio"), "Breaking news");
    assert_eq!(get(p, "/api/dial/push?dial=studio")["ok"], true);
    assert_eq!(get(p, "/api/state")["spaces"][0]["look"], "breaking");
    assert_eq!(get_text(p, "/api/companion-dial/studio"), "Breaking news · LIVE");
    get(p, "/api/fire?space=flashcam1&look=off");
    assert_eq!(get_text(p, "/api/dial?dial=b&step=1"), "FlashCam On");
    get(p, "/api/fire?space=main&look=am");
    // RossTalk
    let mut s = TcpStream::connect(("127.0.0.1", p + 1)).unwrap();
    s.write_all(b"macro on KFSN-BREAKING\r\n").unwrap();
    drop(s);
    sleep(200);
    assert_eq!(get(p, "/api/state")["spaces"][0]["look"], "breaking");
    // a refused command is a 409, an unknown route a 404, a bad space a 400
    post(p, "/api/spaces/main/onair", json!({"on": true}));
    assert_eq!(http(p, "POST", "/api/spaces/main/fire", Some(json!({"look": "night"}))).0, 409);
    assert_eq!(http(p, "GET", "/api/nope", None).0, 404);
    assert_eq!(http(p, "POST", "/api/spaces/nope/fire", Some(json!({"look": "am"}))).0, 400);
    // live feed (what KGO 3D reads): hello and levels carry the station
    let msgs = ws_messages(p, |m| m.iter().any(|x| x["type"] == "levels"));
    let hello = msgs.iter().find(|m| m["type"] == "hello").unwrap();
    assert_eq!(hello["station"]["id"], "kfsn");
    assert_eq!(hello["spaces"].as_array().unwrap().len(), 2);
    assert_eq!(hello["spaces"][0]["groups"]["key"]["u"], 1);
    assert_eq!(msgs.iter().find(|m| m["type"] == "levels").unwrap()["station"], "kfsn");
    // the panel's files are served
    assert!(get_text(p, "/").contains("<html"));
    assert!(get_text(p, "/app.js").len() > 1000);
    assert_eq!(http(p, "GET", "/../stations/kgo/station.json", None).0, 403);
    sleep(300);
    assert!(std::path::Path::new(&dir).join("events.log").exists());
}

#[test]
fn unknown_station_stops_with_the_list() {
    let out = Command::new(BIN).args(["--station=wxyz", "--port=18599", "--no-sacn"]).current_dir(root()).output().unwrap();
    assert_eq!(out.status.code(), Some(2));
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("Stations here: kfsn, kgo"), "{}", err);
}

fn copy(name: &str, port: u16, peer: u16, dir: &str, station: &str) -> Vec<String> {
    vec![format!("--station={}", station), format!("--node={}", name), format!("--port={}", port), format!("--peer=http://127.0.0.1:{}", peer),
        format!("--data={}", dir), "--no-sacn".into(), "--no-rosstalk".into(), "--no-closures".into()]
}
fn role(port: u16) -> String { get(port, "/api/peer")["role"].as_str().unwrap_or("").to_string() }
fn wait_role(port: u16, want: &str, ms: u64) -> bool {
    let t = Instant::now();
    while t.elapsed() < Duration::from_millis(ms) { if role(port) == want { return true; } sleep(50); }
    false
}

#[test]
fn two_rust_copies_fail_over() {
    let (pa, pb) = (18610, 18620);
    let a = start(&copy("A", pa, pb, &tmpdir("a"), "kfsn"));
    let _b = start(&copy("B", pb, pa, &tmpdir("b"), "kfsn"));
    wait_up(pa); wait_up(pb);
    assert!(wait_role(pa, "leader", 6000), "A leads");
    assert!(wait_role(pb, "follower", 3000), "B follows");
    // a panel command sent to the follower runs on the leader
    assert_eq!(post(pb, "/api/spaces/main/fire", json!({"look": "night", "fade": 0}))["ok"], true);
    sleep(600);
    assert_eq!(get(pa, "/api/state")["spaces"][0]["look"], "night");
    assert_eq!(get(pb, "/api/state")["spaces"][0]["look"], "night");
    let lb = get(pb, "/api/levels?universes=1");
    assert_eq!(lb["universes"]["1"]["priority"], 140, "the follower sends at the backup priority");
    assert_eq!(get(pa, "/api/levels?universes=1")["universes"]["1"]["priority"], 150);
    assert_eq!(get_text(pb, "/api/companion-peer"), "B FOLLOWER · peer leader");
    // the leader dies mid-hit: B takes over with the hit still running
    assert_eq!(get(pa, "/api/chase?chase=bigwin")["ok"], true);
    sleep(500);
    drop(a);
    assert!(wait_role(pb, "leader", 4000), "B takes over");
    let st = get(pb, "/api/state");
    assert_eq!(st["spaces"][0]["chase"]["name"], "bigwin");
    assert_eq!(get(pb, "/api/levels?universes=1")["universes"]["1"]["priority"], 150);
}

#[test]
fn a_copy_for_another_station_is_not_taken_as_the_peer() {
    let (pa, pb) = (18630, 18640);
    let _a = start(&copy("A", pa, pb, &tmpdir("sa"), "kgo"));
    let _b = start(&copy("B", pb, pa, &tmpdir("sb"), "kfsn"));
    wait_up(pa); wait_up(pb);
    assert!(wait_role(pa, "leader", 6000));
    assert!(wait_role(pb, "leader", 6000));
    let e = get(pa, "/api/peer")["peer"]["error"].as_str().unwrap_or("").to_string();
    assert!(e.contains("runs the kfsn station file"), "{}", e);
}

#[test]
fn rust_and_node_copies_pair_with_each_other() {
    if Command::new("node").arg("--version").output().is_err() { eprintln!("node not installed: skipped"); return; }
    let (pa, pb) = (18650, 18660);
    let _a = start(&copy("A", pa, pb, &tmpdir("ra"), "kgo"));
    let mut args = vec!["src/server.js".to_string()];
    args.extend(copy("B", pb, pa, &tmpdir("nb"), "kgo"));
    let _b = Proc(Command::new("node").args(&args).current_dir(root()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap());
    wait_up(pa); wait_up(pb);
    assert!(wait_role(pa, "leader", 6000), "Rust A leads");
    assert!(wait_role(pb, "follower", 3000), "Node B follows");
    assert_eq!(post(pb, "/api/spaces/main/fire", json!({"look": "night", "fade": 0}))["ok"], true);
    sleep(600);
    assert_eq!(get(pb, "/api/state")["spaces"][0]["look"], "night");
    assert_eq!(get(pa, "/api/state")["spaces"][0]["look"], "night");
}

/// One HTTP request with extra headers; returns (status, body text).
fn http_h(port: u16, method: &str, path: &str, body: Option<Value>, headers: &[(&str, &str)]) -> (u16, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let b = body.map(|v| v.to_string()).unwrap_or_default();
    let extra: String = headers.iter().map(|(k, v)| format!("{}: {}\r\n", k, v)).collect();
    write!(s, "{} {} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n{}content-length: {}\r\nconnection: close\r\n\r\n{}", method, path, extra, b.len(), b).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    let code = out.split_whitespace().nth(1).unwrap().parse().unwrap();
    (code, out.split_once("\r\n\r\n").map(|x| x.1.to_string()).unwrap_or_default())
}

#[test]
fn setup_and_look_editing_unlock_with_the_programmer_pin() {
    let dir = tmpdir("prog");
    let p = 18680;
    let _c = start(&["--station=kfsn".into(), format!("--port={}", p), format!("--rosstalk={}", p + 1), format!("--closures={}", p + 2), format!("--data={}", dir), "--no-sacn".into(), "--programmer-pin=2468".into()]);
    wait_up(p);
    let who = get(p, "/api/setup/whoami");
    assert_eq!((who["programmer"].clone(), who["pinSet"].clone(), who["timeoutMin"].as_f64()), (json!(false), json!(true), Some(30.0)));
    assert_eq!(http(p, "POST", "/api/setup/unlock", Some(json!({"pin": "0000"}))).0, 403);
    let (code, body) = http(p, "POST", "/api/setup/unlock", Some(json!({"pin": "2468"})));
    assert_eq!(code, 200, "{}", body);
    let sess = serde_json::from_str::<Value>(&body).unwrap()["session"].as_str().unwrap().to_string();
    let key = [("x-lx-programmer", sess.as_str())];
    let def = json!({"def": {"groups": {"key": 50}}});
    // operators: firing works, Setup, config and look editing don't
    assert_eq!(post(p, "/api/spaces/main/fire", json!({"look": "am"}))["ok"], true);
    assert_eq!(http(p, "GET", "/api/config", None).0, 403);
    assert_eq!(http(p, "POST", "/api/spaces/main/looks/pt/save", Some(def.clone())).0, 403);
    assert_eq!(http(p, "POST", "/api/spaces/main/preview", Some(def.clone())).0, 403);
    assert_eq!(http(p, "GET", "/api/setup/main/rig", None).0, 403);
    // the visualizer's patch stays open
    assert_eq!(http(p, "GET", "/api/spaces/main/patch", None).0, 200);
    // with the key
    assert_eq!(serde_json::from_str::<Value>(&http_h(p, "GET", "/api/setup/whoami", None, &key).1).unwrap()["programmer"], true);
    assert_eq!(http_h(p, "GET", "/api/config", None, &key).0, 200);
    let (code, body) = http_h(p, "POST", "/api/spaces/main/looks/pt/save", Some(def), &key);
    assert_eq!(code, 200, "{}", body);
    let rig: Value = serde_json::from_str(&http_h(p, "GET", "/api/setup/main/rig", None, &key).1).unwrap();
    assert!(rig.get("readOnly").is_none(), "Setup edits run on this build");
    assert!(rig["groups"]["key"]["u"].is_number());
    assert!(rig["others"].is_array(), "the patch grid gets the other spaces' fixtures");
    let r: Value = serde_json::from_str(&http_h(p, "POST", "/api/setup/main/addFixture", Some(json!({"channel": 900})), &key).1).unwrap();
    assert_eq!(r["message"], "Pick a profile (mode)", "{}", r);
    // edits made unlocked log as the programmer
    // the log fills from the main loop, so give it a moment
    let logged = |l: &Value| l.as_array().unwrap().iter().any(|e| e["type"] == "save" || e["by"] == "Programmer");
    let mut log = get(p, "/api/log?n=20");
    for _ in 0..40 { if logged(&log) { break; } sleep(50); log = get(p, "/api/log?n=20"); }
    assert!(logged(&log), "{}", log);
    // changing the PIN needs the current one
    assert_eq!(serde_json::from_str::<Value>(&http_h(p, "POST", "/api/setup/pin", Some(json!({"current": "9", "pin": "1357"})), &key).1).unwrap()["ok"], false);
    assert_eq!(serde_json::from_str::<Value>(&http_h(p, "POST", "/api/setup/pin", Some(json!({"current": "2468", "pin": "1357"})), &key).1).unwrap()["ok"], true);
    assert!(std::fs::read_to_string(format!("{}/rig.json", dir)).map(|s| s.contains("_access") && !s.contains("1357")).unwrap_or(false), "kept hashed in rig.json");
    // LOCK ends the session
    http_h(p, "POST", "/api/setup/lock", Some(json!({})), &key);
    assert_eq!(http_h(p, "GET", "/api/config", None, &key).0, 403);
    // wrong PINs: five, then a minute's wait (the change above counted one)
    for _ in 0..4 { assert_eq!(http(p, "POST", "/api/setup/unlock", Some(json!({"pin": "0000"}))).0, 403); }
    assert_eq!(http(p, "POST", "/api/setup/unlock", Some(json!({"pin": "1357"}))).0, 429);
    // the programmer's page
    assert!(get_text(p, "/setup").contains("v2/setup.js"));
    assert_eq!(http(p, "GET", "/setup/", None).0, 302);
}

#[test]
fn first_setup_sets_the_programmer_pin() {
    let dir = tmpdir("noprog");
    let p = 18690;
    let _c = start(&["--station=kfsn".into(), format!("--port={}", p), format!("--rosstalk={}", p + 1), format!("--closures={}", p + 2), format!("--data={}", dir), "--no-sacn".into()]);
    wait_up(p);
    let (code, body) = http(p, "GET", "/api/config", None);
    assert_eq!(code, 403);
    assert!(body.contains("Set a programmer PIN"), "{}", body);
    assert_eq!(get(p, "/api/setup/whoami")["pinSet"], false);
    assert_eq!(post(p, "/api/setup/pin", json!({"pin": "12"}))["ok"], false, "too short");
    let r = post(p, "/api/setup/pin", json!({"pin": "8642"}));
    assert_eq!(r["ok"], true, "{}", r);
    let sess = r["session"].as_str().unwrap().to_string();
    assert_eq!(http_h(p, "GET", "/api/config", None, &[("x-lx-programmer", sess.as_str())]).0, 200);
    assert_eq!(get(p, "/api/setup/whoami")["pinSet"], true);
    // once set, a second "first" PIN is refused
    assert_eq!(http(p, "POST", "/api/setup/pin", Some(json!({"pin": "1111"}))).0, 403);
}

#[test]
fn control_room_tsl_tally_companion_keys_status_and_trigger_log() {
    let dir = tmpdir("ctlroom");
    let p = 18700;
    let _c = start(&["--station=kfsn".into(), format!("--port={}", p), format!("--rosstalk={}", p + 1), format!("--closures={}", p + 2), format!("--data={}", dir), "--no-sacn".into(), "--programmer-pin=2468".into()]);
    wait_up(p);
    let sess = serde_json::from_str::<Value>(&http(p, "POST", "/api/setup/unlock", Some(json!({"pin": "2468"}))).1).unwrap()["session"].as_str().unwrap().to_string();
    let key = [("x-lx-programmer", sess.as_str())];
    // a fake multiviewer listening for TSL 3.1 over UDP
    let mv = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    mv.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
    let mv_port = mv.local_addr().unwrap().port();
    assert_eq!(http(p, "POST", "/api/setup/tsl/flashcam1", Some(json!({"tsl": null}))).0, 403);
    let tsl = json!({"tsl": {"protocol": "udp", "host": "127.0.0.1", "port": mv_port, "version": "3.1", "index": 6, "label": "CAM"}});
    let (code, body) = http_h(p, "POST", "/api/setup/tsl/flashcam1", Some(tsl), &key);
    assert_eq!(code, 200, "{}", body);
    assert_eq!(serde_json::from_str::<Value>(&http_h(p, "GET", "/api/setup/tsl", None, &key).1).unwrap()["spaces"]["flashcam1"]["from"], "setup");
    assert_eq!(get(p, "/api/fire?space=flashcam1&look=on")["ok"], true);
    sleep(400);
    let mut last = None;
    let mut b = [0u8; 64];
    while let Ok(n) = mv.recv(&mut b) { last = Some(b[..n].to_vec()); }
    let last = last.expect("a TSL packet arrived");
    assert_eq!(last[0], 0x86);
    assert!(String::from_utf8_lossy(&last[2..]).starts_with("CAM: "), "{:?}", String::from_utf8_lossy(&last[2..]));
    assert_eq!(last[1] & 2, 2, "live tally");
    http_h(p, "POST", "/api/setup/tsl/flashcam1", Some(json!({"tsl": null})), &key);
    // Companion: lit from what is live, whoever fired it
    let vars = get(p, "/api/companion/vars");
    assert_eq!(vars["flashcam1__on"], 1);
    assert_eq!(vars["flashcam1_look"], "on");
    assert_eq!(get_text(p, "/api/companion/tally?space=flashcam1&look=on"), "1");
    assert_eq!(get_text(p, "/api/companion/tally?space=flashcam1&what=onair"), "0");
    assert_eq!(http(p, "GET", "/api/companion/tally?space=nope&look=on", None).0, 400);
    get(p, "/api/fire?space=flashcam1&look=off");
    assert_eq!(get_text(p, "/api/companion/tally?space=flashcam1&look=on"), "0");
    // status: no PIN, every universe with its priority and who sends it, the trigger log
    let st = get(p, "/api/status");
    assert_eq!((st["ok"].clone(), st["role"].clone()), (json!(true), json!("leader")));
    let iu = st["spaces"].as_array().unwrap().iter().find(|x| x["id"] == "flashcam1").unwrap()["universes"][0].clone();
    let u = st["universes"].as_array().unwrap().iter().find(|u| u["universe"] == iu).unwrap();
    assert!(u["sending"]["priority"].as_i64().unwrap() >= 1);
    assert_eq!(u["setting"]["priority"], u["sending"]["priority"]);
    assert!(st["triggers"].as_array().unwrap().iter().any(|x| x["source"] == "companion" && x["did"].as_array().unwrap().iter().any(|d| d["text"].as_str().unwrap_or("").contains("FlashCam"))), "{}", st["triggers"]);
    let t = get(p, "/api/triggers?n=1");
    assert_eq!(t.as_array().unwrap().len(), 1);
    assert_eq!(t[0]["input"], "Companion fire off (flashcam1)");
    assert!(get_text(p, "/status").contains("<title>"));
}

/// tools/parity.js: the same requests to a Rust copy and a Node copy give the same answers, state, levels on the
/// wire, patch, groups, palettes, priorities, tally settings, Companion keys and trigger log (skipped without node).
#[test]
fn rust_and_node_builds_answer_the_same() {
    if Command::new("node").arg("--version").output().is_err() { eprintln!("node not installed: skipped"); return; }
    for (station, port) in [("kgo", 18920), ("kfsn", 18940)] {
        let out = Command::new("node").args(["tools/parity.js", &format!("--station={}", station), &format!("--port={}", port), &format!("--rust={}", BIN)])
            .current_dir(root()).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout).to_string() + &String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{}: {}", station, text);
        assert!(text.contains("checks the same in both builds"), "{}", text);
    }
}
