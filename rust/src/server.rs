//! The running controller: HTTP API and director panel, RossTalk, closures, sACN out and in, the WebSocket
//! live feed, and the peer copy that takes over if this one stops. Same options, routes and JSON as src/server.js.
use crate::config::from_value;
use crate::engine::Engine;
use crate::http::{post_json, read_request, write_response, Request};
use crate::peer::{Peer, Settings, Submit};
use crate::sacn::{SacnReceiver, SacnSender};
use crate::station::{default_hit_space, simulation_start};
use crate::util::{b64_encode, iso, now_ms, num, truthy};
use crate::ws::{self, Hub};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

pub const VERSION: &str = "0.3.0";

static STOP: AtomicBool = AtomicBool::new(false);
extern "C" fn on_signal(_: i32) { STOP.store(true, Ordering::SeqCst); }
extern "C" { fn signal(signum: i32, handler: extern "C" fn(i32)) -> usize; }

struct Core {
    e: Engine,
    p: Peer,
    recent: VecDeque<Value>,
    health: Map<String, Value>,
    state_dirty: bool,
    log: Option<File>,
}

pub struct Server {
    core: Mutex<Core>,
    hub: Hub,
    root: PathBuf,
    raw: Value,
    logo_file: Option<PathBuf>,
    station_id: String,
    node: String,
    peer_url: Option<String>,
    token: Option<String>,
    sender: Mutex<Option<SacnSender>>,
    receiver: Option<SacnReceiver>,
    universes: Vec<u16>,
    hit_space: Option<String>,
    settings: Settings,
    started: f64,
    level_seq: AtomicU64,
    looks_file: PathBuf,
    rig_file: PathBuf,
    state_file: PathBuf,
    /// Programmer sessions (x-lx-programmer) from unlocking Setup with the shared PIN: token -> expiry.
    sessions: Mutex<HashMap<String, f64>>,
    prog_timeout_ms: f64,
    bad_pins: Mutex<HashMap<String, Vec<f64>>>,
    dials: Mutex<HashMap<String, usize>>,
    /// TSL UMD tally to the multiviewer (None with --no-tsl). Only the leading copy sends.
    tsl: Mutex<Option<crate::tsl::TslOut>>,
    tsl_on: bool,
}

type Out = Result<Reply, String>;
enum Reply { Json(Value), Text(String) }

fn ok(v: Value) -> Out { Ok(Reply::Json(v)) }

/// --key=value and --flag, like the Node build.
pub fn parse_args(argv: &[String]) -> HashMap<String, String> {
    argv.iter().map(|a| match a.strip_prefix("--") {
        Some(rest) => match rest.split_once('=') { Some((k, v)) => (k.to_string(), v.to_string()), None => (rest.to_string(), "true".to_string()) },
        None => (a.clone(), "true".to_string()),
    }).collect()
}

/// The project folder (stations/, public/, config/): --root, LX_ROOT, next to the binary, the working folder, or the build folder.
fn find_root(args: &HashMap<String, String>) -> PathBuf {
    if let Some(r) = args.get("root").cloned().or_else(|| std::env::var("LX_ROOT").ok()) { return PathBuf::from(r); }
    let looks_right = |p: &Path| (p.join("stations").is_dir() || p.join("config/stations").is_dir()) && p.join("public").is_dir();
    let mut tries: Vec<PathBuf> = vec![];
    if let Ok(exe) = std::env::current_exe() { tries.extend(exe.ancestors().skip(1).map(|p| p.to_path_buf())); }
    if let Ok(cwd) = std::env::current_dir() { tries.extend(cwd.ancestors().map(|p| p.to_path_buf())); }
    tries.push(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/..")));
    tries.into_iter().find(|p| looks_right(p)).unwrap_or_else(|| PathBuf::from("."))
}

fn lock(m: &Mutex<Core>) -> MutexGuard<'_, Core> { m.lock().unwrap_or_else(|e| e.into_inner()) }
fn s60(v: Option<&Value>, d: &str) -> String {
    let s = match v { Some(Value::String(s)) if !s.is_empty() => s.clone(), Some(v) if truthy(v) => v.to_string(), _ => d.to_string() };
    s.chars().take(60).collect()
}
/// A command object, leaving out fields the caller did not give (as JSON.stringify drops undefined).
fn cmd(pairs: Vec<(&str, Value)>) -> Value {
    Value::Object(pairs.into_iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.to_string(), v)).collect())
}

/// Runs the controller until SIGINT/SIGTERM. Returns the process exit code.
pub fn run(argv: Vec<String>) -> i32 {
    let args = parse_args(&argv);
    let arg = |k: &str| args.get(k).filter(|v| v.as_str() != "true").cloned();
    let flag = |k: &str| args.contains_key(k);
    let root = find_root(&args);
    use crate::stations::{station_ids, default_station, station_dir, station_file, data_dir_for, brand_file};
    let have = || { let v = station_ids(&root); if v.is_empty() { "none".to_string() } else { v.join(", ") } };

    // ---------- station file: stations/<id>/station.json (see src/stations.rs) ----------
    let station_arg = arg("station").or_else(|| default_station(&root, std::env::var("LX_STATION").ok()));
    if station_arg.is_none() && arg("config").is_none() {
        eprintln!("Say which station to run: --station=<id> (stations here: {}), or put its id in stations/default", have());
        return 2;
    }
    let station_arg = station_arg.unwrap_or_else(|| "default".into());
    if station_arg.is_empty() || !station_arg.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        eprintln!("Bad --station name: {}", station_arg);
        return 2;
    }
    let config_path = arg("config").map(PathBuf::from).unwrap_or_else(|| station_file(&root, &station_arg));
    let raw: Value = match fs::read_to_string(&config_path).map_err(|e| e.to_string()).and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string())) {
        Ok(v) => v,
        Err(e) => { eprintln!("Cannot read station file {}: {}\nStations here: {}", config_path.display(), e, have()); return 2; }
    };
    // The station's own folder (its logo). A --config file that isn't a station.json uses the station folder by name.
    let station_home = if config_path.file_name().map(|n| n == "station.json").unwrap_or(false) { config_path.parent().map(PathBuf::from).unwrap_or_default() } else { station_dir(&root, &station_arg) };
    let logo_file = brand_file(&station_home, raw.pointer("/product/logo").and_then(|v| v.as_str()));
    let config = match from_value(raw.clone()) { Ok(c) => c, Err(e) => { eprintln!("{}: {}", config_path.display(), e); return 2; } };
    let ctl = config.controller.clone();
    let station_id = raw["station"]["id"].as_str().map(String::from).unwrap_or_else(|| station_arg.to_lowercase());
    let data_dir = arg("data").map(PathBuf::from).unwrap_or_else(|| data_dir_for(&root, &station_id));
    if let Err(e) = fs::create_dir_all(&data_dir) { eprintln!("Cannot make data folder {}: {}", data_dir.display(), e); return 2; }
    let looks_file = data_dir.join("looks.json");
    let rig_file = data_dir.join("rig.json"); // patch, group and palette edits from the Setup screens
    let log_path = data_dir.join("events.log");
    let state_file = data_dir.join("state.json");
    let http_port: u16 = arg("port").and_then(|p| p.parse().ok()).or(ctl.http_port).unwrap_or(8080);
    let node: String = arg("node").unwrap_or_else(|| "A".into()).to_uppercase().chars().take(1).collect();
    let peer_url = arg("peer").map(|p| p.trim_end_matches('/').to_string());
    if flag("backup") {
        eprintln!("--backup is gone: run two copies with --node=A --peer=http://B:8080 and --node=B --peer=http://A:8080");
        return 2;
    }
    let token = arg("token").or_else(|| std::env::var("LX_TOKEN").ok()).filter(|t| !t.is_empty());
    // Programmer access: Setup and look editing unlock with one shared PIN, set on the Setup page the first time
    // (or with --programmer-pin when none is set). --clear-programmer-pin forgets it. Running the show needs none.
    let prog_timeout_ms = arg("programmer-timeout").and_then(|t| t.parse::<f64>().ok()).unwrap_or(30.0).max(1.0) * 60000.0;
    let seed_pin = arg("programmer-pin").filter(|p| p != "true");
    if let Some(p) = &seed_pin { if !crate::access::pin_shape(p) { eprintln!("--programmer-pin must be 4 to 12 characters with no spaces"); return 2; } }
    let sim = flag("sim");
    let bind_host = arg("host").unwrap_or_else(|| "0.0.0.0".into());

    // ---------- engine ----------
    let looks_state: Option<Value> = fs::read_to_string(&looks_file).ok().and_then(|s| serde_json::from_str(&s).ok());
    let persisted: Option<Value> = fs::read_to_string(&state_file).ok().and_then(|s| serde_json::from_str(&s).ok());
    let mut engine = match Engine::new(&config, Box::new(now_ms), looks_state.as_ref()) {
        Ok(e) => e,
        Err(e) => { eprintln!("{}: {}", config_path.display(), e); return 2; }
    };
    for w in &engine.warnings { eprintln!("Station file warning: {}", w); }
    if logo_file.is_some() { engine.product["logo"] = json!("/brand/logo"); }
    // Fixture profiles offered on the Patch screen: the shared library and any the station keeps for itself.
    engine.library = crate::rigedit::load_library(&root.join("config/fixtures"), "config/fixtures");
    let own = station_home.join("fixtures");
    let own_label = own.strip_prefix(&root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_else(|_| own.to_string_lossy().to_string());
    for (k, v) in crate::rigedit::load_library(&own, &own_label) { engine.library.insert(k, v); }
    if let Some(r) = fs::read_to_string(&rig_file).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()) { engine.load_rig(&r); }
    if flag("clear-programmer-pin") && engine.programmer_access().is_some() { let _ = engine.set_programmer_pin(None, "startup"); }
    else if let Some(p) = &seed_pin { if engine.programmer_access().is_none() { let _ = engine.set_programmer_pin(Some(&crate::access::pin_record(p)), "startup"); } }
    let settings = Settings::from(&ctl.redundancy);
    let peer = Peer::new(&node, &mut engine, raw.get("triggers").cloned().unwrap_or(json!({})), peer_url.is_none(), settings.clone(), persisted);
    let universes: Vec<u16> = engine.spaces.values().flat_map(|s| s.universes.clone()).collect::<BTreeSet<_>>().into_iter().collect();

    // ---------- sACN ----------
    let (sender, receiver) = if flag("no-sacn") { (None, None) } else {
        let base = ctl.sacn.source_name.clone().unwrap_or_else(|| engine.product["name"].as_str().unwrap_or("LX").to_string());
        let base = base.strip_suffix("-Primary").unwrap_or(&base).to_string();
        let unicast = arg("unicast").and_then(|a| a.parse::<Ipv4Addr>().ok());
        let iface = arg("iface").and_then(|a| a.parse::<Ipv4Addr>().ok());
        match SacnSender::new(&format!("{}-{}", base, node), unicast, iface) {
            Ok(s) => { let r = SacnReceiver::start(&universes, s.cid); (Some(s), Some(r)) }
            Err(e) => { eprintln!("sACN output could not start: {}", e); (None, None) }
        }
    };

    let mut health = Map::new();
    health.insert("started".into(), num(now_ms().floor()));
    let log = OpenOptions::new().create(true).append(true).open(&log_path).ok();
    let server = Arc::new(Server {
        core: Mutex::new(Core { e: engine, p: peer, recent: VecDeque::new(), health, state_dirty: true, log }),
        hub: Hub::new(), root: root.clone(), raw: raw.clone(), logo_file: logo_file.clone(), station_id: station_id.clone(), node: node.clone(),
        peer_url: peer_url.clone(), token, sender: Mutex::new(sender), receiver, universes: universes.clone(),
        hit_space: default_hit_space(&raw), settings, started: now_ms(), level_seq: AtomicU64::new(0), looks_file, rig_file, state_file, sessions: Mutex::new(HashMap::new()), prog_timeout_ms, bad_pins: Mutex::new(HashMap::new()), dials: Mutex::new(HashMap::new()),
        tsl: Mutex::new(if flag("no-tsl") { None } else { Some(crate::tsl::TslOut::new()) }), tsl_on: !flag("no-tsl"),
    });

    // ---------- inputs ----------
    let rt_port: u16 = arg("rosstalk").and_then(|p| p.parse().ok()).or(ctl.rosstalk_port).unwrap_or(7788);
    let cl_port: u16 = arg("closures").and_then(|p| p.parse().ok()).or(ctl.closure_udp_port).unwrap_or(7789);
    if !flag("no-rosstalk") { server.clone().start_rosstalk(rt_port); }
    if !flag("no-closures") { server.clone().start_closures(cl_port); }

    if sim && peer_url.is_none() {
        let mut c = lock(&server.core);
        c.e.log("system", json!({"message": "Simulation mode: starting looks from the station file, simulated light sensor"}));
        simulation_start(&mut c.e, &raw);
        let lux = c.e.spaces.values().find_map(|s| s.sensor.as_ref()).and_then(|x| x.lux).map(num).unwrap_or(Value::Null);
        c.health.insert("sim".into(), json!({"sensor": "manual", "lux": lux}));
    }

    // ---------- threads ----------
    if peer_url.is_some() { let s = server.clone(); std::thread::spawn(move || s.poll_loop()); }
    { let s = server.clone(); std::thread::spawn(move || s.persist_loop()); }
    let listener = match TcpListener::bind((bind_host.as_str(), http_port)) {
        Ok(l) => l,
        Err(e) => { eprintln!("Cannot listen on {}:{}: {}", bind_host, http_port, e); return 2; }
    };
    { let s = server.clone(); std::thread::spawn(move || {
        for st in listener.incoming().flatten() { let s = s.clone(); std::thread::spawn(move || s.connection(st)); }
    }); }
    unsafe { signal(2, on_signal); signal(15, on_signal); }

    let rel = config_path.strip_prefix(&root).map(|p| p.display().to_string()).unwrap_or_else(|_| config_path.display().to_string());
    let (sname, role) = { let c = lock(&server.core); (c.e.station.1.clone(), c.p.role.clone()) };
    let pname = lock(&server.core).e.product["name"].as_str().unwrap_or("").to_string();
    println!("{} {} (Rust), station {} ({}), copy {}{}", pname, VERSION, sname, rel, node,
        peer_url.as_ref().map(|p| format!(", peer {}", p)).unwrap_or_else(|| ", no peer".into()));
    println!("  Director panel   http://localhost:{}/", http_port);
    println!("  Output monitor   http://localhost:{}/monitor", http_port);
    println!("  Live feed        ws://localhost:{}/ws", http_port);
    println!("  RossTalk TCP {}, closures UDP {}, sACN universes {}{}", rt_port, cl_port,
        universes.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(", "), if server.sender.lock().unwrap().is_some() { "" } else { " (sACN off)" });
    let _ = std::io::stdout().flush();
    lock(&server.core).e.log("system", json!({"message": format!("Started {} copy {} ({}){}{}", station_id.to_uppercase(), node, role,
        peer_url.as_ref().map(|p| format!(", peer {}", p)).unwrap_or_default(), if sim { ", simulation" } else { "" })}));

    server.main_loop();
    0
}

impl Server {
    // ---------- commands ----------
    /// Every change goes through here: run on this copy if it leads, otherwise passed to the leader.
    fn submit(&self, c: Value) -> Result<Value, String> {
        let r = {
            let mut g = lock(&self.core);
            let core = &mut *g;
            let r = core.p.submit(&mut core.e, c.clone());
            if c["op"] == "sensor" && matches!(r, Submit::Done(_)) && core.p.role == "leader" {
                core.health.insert("sensor".into(), json!({"at": num(now_ms().floor()), "space": c["space"]}));
                if let Some(sim) = core.health.get_mut("sim") { sim["lux"] = c["lux"].clone(); }
            }
            r
        };
        match r {
            Submit::Done(r) => r,
            Submit::Proxy(body) => match self.post("/api/peer/apply", &body, 1500) {
                Ok(v) if v.get("notLeader") != Some(&Value::Bool(true)) => Ok(v),
                _ => { let mut g = lock(&self.core); let core = &mut *g; Ok(core.p.queue(&core.e, c)) }
            },
        }
    }
    fn post(&self, path: &str, body: &Value, timeout_ms: u64) -> Result<Value, String> {
        match &self.peer_url { Some(u) => post_json(u, path, body, timeout_ms, self.token.as_deref()), None => Err("No peer configured".into()) }
    }

    // ---------- redundancy ----------
    fn poll_loop(self: Arc<Self>) {
        let every = Duration::from_millis(self.settings.poll_ms.max(20.0) as u64);
        let sync_timeout = (self.settings.failover_ms / 2.0).max(300.0) as u64;
        loop {
            std::thread::sleep(every);
            let body = { let mut g = lock(&self.core); let c = &mut *g; c.p.prepare_poll(&c.e) };
            let Some(body) = body else { continue };
            let t0 = now_ms();
            let res = self.post("/api/peer/sync", &body, sync_timeout);
            let rtt = now_ms() - t0;
            let fwd = { let mut g = lock(&self.core); let c = &mut *g; c.p.on_poll(&mut c.e, &body, res, rtt); c.p.take_forwards(&c.e) };
            for (id, b) in fwd {
                let res = self.post("/api/peer/apply", &b, 1500);
                let mut g = lock(&self.core); let c = &mut *g;
                c.p.on_forward_result(&mut c.e, id, res);
            }
        }
    }
    fn handover(&self, by: String) -> Value {
        let prep = { let c = lock(&self.core); c.p.prepare_handover(&c.e) };
        let (term, body) = match prep { Ok(x) => x, Err(v) => return v };
        let res = self.post("/api/peer/promote", &body, 3000);
        let mut g = lock(&self.core); let c = &mut *g;
        c.p.finish_handover(&mut c.e, term, res, &by)
    }

    /// Saves the live state so a copy that restarts alone comes back with its last look.
    fn persist_loop(self: Arc<Self>) {
        let mut last = String::new();
        loop {
            std::thread::sleep(Duration::from_millis(1000));
            let (body, key) = {
                let c = lock(&self.core);
                if c.p.role != "leader" { continue; }
                let mut snap = c.e.export_state(false);
                if let Some(sp) = snap.get_mut("spaces").and_then(|v| v.as_object_mut()) {
                    for s in sp.values_mut() {
                        if let Some(o) = s.as_object_mut() {
                            o.remove("idleMs");
                            o.insert("fadeRemainingMs".into(), json!(0));
                            if let Some(t) = o.get("target").cloned() { o.insert("cur".into(), t); }
                        }
                    }
                }
                let key = json!({"node": self.node, "term": c.p.term, "state": snap}).to_string();
                (json!({"node": self.node, "term": c.p.term, "savedAt": crate::util::iso(now_ms()), "state": snap}).to_string(), key)
            };
            if key == last { continue; }
            last = key;
            let tmp = self.state_file.with_extension("json.tmp");
            if fs::write(&tmp, body).is_ok() { let _ = fs::rename(&tmp, &self.state_file); }
        }
    }

    // ---------- network inputs ----------
    fn input_error(&self, source: &str, e: &str) { lock(&self.core).e.log("error", json!({"source": source, "message": e})); }

    fn start_rosstalk(self: Arc<Self>, port: u16) {
        lock(&self.core).health.insert("rosstalk".into(), json!({"port": port, "clients": 0, "last": null, "lastText": null, "listening": false}));
        let l = match TcpListener::bind(("0.0.0.0", port)) {
            Ok(l) => l,
            Err(e) => { lock(&self.core).health["rosstalk"]["error"] = json!(e.to_string()); self.input_error("rosstalk", &e.to_string()); return; }
        };
        lock(&self.core).health["rosstalk"]["listening"] = json!(true);
        std::thread::spawn(move || for st in l.incoming().flatten() {
            let s = self.clone();
            std::thread::spawn(move || s.rosstalk_client(st));
        });
    }
    fn rosstalk_client(&self, mut st: TcpStream) {
        use std::io::Read;
        let who = format!("rosstalk {}", st.peer_addr().map(|a| a.ip().to_string()).unwrap_or_default());
        let bump = |d: i64| { let mut c = lock(&self.core); let n = c.health["rosstalk"]["clients"].as_i64().unwrap_or(0) + d; c.health["rosstalk"]["clients"] = json!(n); };
        bump(1);
        let mut buf: Vec<u8> = vec![];
        let mut tmp = [0u8; 4096];
        'outer: loop {
            let n = match st.read(&mut tmp) { Ok(0) | Err(_) => break, Ok(n) => n };
            buf.extend_from_slice(&tmp[..n]);
            if buf.len() > 65536 { break; }
            while let Some(i) = buf.iter().position(|b| *b == b'\r' || *b == b'\n') {
                let line = String::from_utf8_lossy(&buf[..i]).into_owned();
                let skip = if buf[i] == b'\r' { if i + 1 < buf.len() { if buf[i + 1] == b'\n' { 2 } else { 1 } } else { break } } else { 1 };
                buf.drain(..i + skip);
                {
                    let mut c = lock(&self.core);
                    c.health["rosstalk"]["last"] = num(now_ms().floor());
                    c.health["rosstalk"]["lastText"] = json!(line.chars().take(80).collect::<String>());
                }
                if line.trim().is_empty() { continue; }
                if let Err(e) = self.submit(json!({"op": "rosstalk", "text": line, "source": "rosstalk", "by": who, "broadcast": true})) { self.input_error("rosstalk", &e); }
                if STOP.load(Ordering::SeqCst) { break 'outer; }
            }
        }
        // a lone \r at the very end of the stream still ends a line
        if buf.last() == Some(&b'\r') {
            let line = String::from_utf8_lossy(&buf[..buf.len() - 1]).into_owned();
            if !line.trim().is_empty() { let _ = self.submit(json!({"op": "rosstalk", "text": line, "source": "rosstalk", "by": who, "broadcast": true})); }
        }
        bump(-1);
    }
    fn start_closures(self: Arc<Self>, port: u16) {
        lock(&self.core).health.insert("closures".into(), json!({"port": port, "last": null, "listening": false}));
        let sock = (|| -> std::io::Result<UdpSocket> {
            let s = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::DGRAM, Some(socket2::Protocol::UDP))?;
            s.set_reuse_address(true)?;
            s.bind(&socket2::SockAddr::from(std::net::SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)))?;
            Ok(s.into())
        })();
        let sock = match sock { Ok(s) => s, Err(e) => { lock(&self.core).health["closures"]["error"] = json!(e.to_string()); return; } };
        lock(&self.core).health["closures"]["listening"] = json!(true);
        std::thread::spawn(move || {
            let mut buf = [0u8; 512];
            loop {
                let Ok((n, from)) = sock.recv_from(&mut buf) else { continue };
                let text = String::from_utf8_lossy(&buf[..n]).trim().to_string();
                let mut parts = text.split_whitespace();
                let (Some(word), Some(num_s), None) = (parts.next(), parts.next(), parts.next()) else { continue };
                let state = match word.to_ascii_uppercase().as_str() { "CLOSE" => "close", "OPEN" => "open", _ => continue };
                let Ok(n) = num_s.parse::<i64>() else { continue };
                if !num_s.chars().all(|c| c.is_ascii_digit()) { continue; }
                lock(&self.core).health["closures"]["last"] = num(now_ms().floor());
                if let Err(e) = self.submit(json!({"op": "closure", "n": n, "state": state, "source": "closure", "by": format!("closure {}", from.ip()), "broadcast": true})) {
                    self.input_error("closure", &e);
                }
            }
        });
    }

    // ---------- feed messages ----------
    fn space_patch(&self, c: &Core, id: &str) -> Option<Value> {
        let sp = c.e.spaces.get(id)?;
        let raw = c.e.rig_state.get(id).cloned().or_else(|| c.e.station_rig.get(id).cloned()).unwrap_or(json!({}));
        let groups: Map<String, Value> = sp.groups.iter().map(|(g, d)| (g.clone(), json!({"u": if d.u == 0 { Value::Null } else { json!(d.u) }, "ch": d.ch, "label": sp.cfg.groups.get(g).and_then(|x| x.label.clone())}))).collect();
        let looks: Vec<Value> = c.e.looks.get(id).map(|m| m.keys().map(|n| { let d = c.e.look_def(id, n); json!({"name": n, "label": d.and_then(|d| d.label.clone()).unwrap_or_else(|| n.clone()), "layer": d.and_then(|d| d.layer.clone())}) }).collect()).unwrap_or_default();
        Some(json!({"id": id, "name": sp.cfg.name, "groups": groups, "fixtures": raw.get("fixtures").cloned().unwrap_or(json!([])), "fixtureTypes": raw.get("fixtureTypes").cloned().unwrap_or(json!({})),
            "palettes": raw.get("palettes").cloned().unwrap_or(json!({})), "workLights": sp.cfg.work_lights.as_ref().map(|w| w.group.clone()), "looks": looks}))
    }
    /// Every space's patch, for visualizers that subscribed with patch: true.
    fn patch_msg(&self, c: &Core) -> Value {
        let ids: Vec<String> = c.e.spaces.keys().cloned().collect();
        let spaces: Map<String, Value> = ids.iter().filter_map(|id| self.space_patch(c, id).map(|p| (id.clone(), p)))
            .filter(|(_, p)| p["fixtures"].as_array().map(|a| !a.is_empty()).unwrap_or(false)).collect();
        json!({"type": "patch", "station": c.e.station.0, "spaces": spaces})
    }
    /// Read-only status for anyone in the control room (no PIN): what each universe sends and who else is on it,
    /// which copy leads, the inputs, the tally out and the trigger-to-look log.
    fn status(&self, n: i64) -> Value {
        let seen = self.receiver.as_ref().map(|r| r.seen()).unwrap_or(json!([]));
        let source = self.sender.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|s| s.source_name.clone());
        let tsl = if self.tsl_on {
            let st = self.tsl.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|t| Value::Object(t.status.clone())).unwrap_or(json!({}));
            Some(st)
        } else { None };
        let (mut out, ps, leader) = {
            let c = lock(&self.core);
            let e = &c.e;
            let st = e.state();
            let outputs = e.outputs();
            let pri = e.universe_priorities();
            let mut us: Vec<u16> = pri.keys().filter_map(|k| k.parse().ok()).collect();
            us.sort();
            let me = source.unwrap_or_else(|| format!("{}-{}", e.product["name"].as_str().unwrap_or("LX"), self.node));
            let universes: Vec<Value> = us.into_iter().map(|u| {
                let mine = outputs.get(&u).map(|o| json!({"source": me, "priority": o.priority, "me": true}));
                let others: Vec<Value> = seen.as_array().map(|a| a.iter().filter(|x| x["universes"].as_array().map(|l| l.iter().any(|v| v.as_u64() == Some(u as u64))).unwrap_or(false))
                    .map(|x| json!({"source": x["sourceName"], "priority": x["priority"]})).collect()).unwrap_or_default();
                let all: Vec<&Value> = mine.iter().chain(others.iter()).collect();
                let top = all.iter().filter_map(|x| x["priority"].as_i64()).max();
                let winners: Vec<String> = all.iter().filter(|x| x["priority"].as_i64() == top).map(|x| x["source"].as_str().unwrap_or("").to_string()).collect();
                let winner = if winners.len() > 1 { json!(format!("{} (equal priority, receivers merge or pick one)", winners.join(" + "))) } else { winners.first().map(|w| json!(w)).unwrap_or(Value::Null) };
                let mp = mine.as_ref().and_then(|m| m["priority"].as_i64());
                let over: Vec<String> = match mp { Some(p) => others.iter().filter(|x| x["priority"].as_i64().unwrap_or(0) > p).map(|x| x["source"].as_str().unwrap_or("").to_string()).collect(), None => vec![] };
                json!({"universe": u, "spaces": e.spaces.values().filter(|s| s.universes.contains(&u)).map(|s| s.cfg.name.clone()).collect::<Vec<_>>(),
                    "setting": pri[&u.to_string()], "sending": mine, "others": others, "winner": winner,
                    "warning": if over.is_empty() { Value::Null } else { json!(format!("{} outranks this controller", over.join(", "))) }})
            }).collect();
            let spaces: Vec<Value> = st["spaces"].as_array().cloned().unwrap_or_default().iter().map(|s| {
                let id = s["id"].as_str().unwrap_or("");
                let live = if truthy(&s["panic"]) { "Work light".to_string() }
                    else if s["chase"].is_object() { format!("FX {}", s["chase"]["label"].as_str().unwrap_or("")) }
                    else if s["look"].as_str().map(|l| !l.is_empty() && l != "off").unwrap_or(false) { s["lookLabel"].as_str().filter(|l| !l.is_empty()).or(s["look"].as_str()).unwrap_or("").to_string() }
                    else { "Off".into() };
                json!({"id": id, "name": s["name"], "live": live, "onAir": s["onAir"], "panic": s["panic"], "preview": truthy(&s["preview"]),
                    "universes": e.spaces.get(id).map(|x| x.universes.clone()).unwrap_or_default(), "tsl": e.tsl_config(id)})
            }).collect();
            let ps = c.p.status(e.now());
            let leader = e.output_role == "leader";
            (json!({"ok": true, "product": st["product"], "station": st["station"], "node": self.node, "role": e.output_role, "peer": ps, "time": iso(now_ms()),
                "spaces": spaces, "universes": universes,
                "inputs": {"rosstalk": c.health.get("rosstalk").cloned().unwrap_or(Value::Null), "closures": c.health.get("closures").cloned().unwrap_or(Value::Null)},
                "tsl": match &tsl { Some(t) => json!({"sending": leader, "destinations": t}), None => json!({"disabled": true}) },
                "triggers": e.triggers(n, None), "triggersFrom": self.node}), ps, leader)
        };
        // a follower shows the leader's trigger log: the leader is the copy that ran them
        if !leader && truthy(&ps["peer"]["ok"]) {
            if let Some(url) = &self.peer_url {
                if let Ok(t) = crate::http::get_json(url, &format!("/api/triggers?n={}", n), 400, self.token.as_deref()) {
                    if t.is_array() { out["triggers"] = t; out["triggersFrom"] = ps["peer"]["node"].as_str().filter(|x| !x.is_empty()).map(|x| json!(x)).unwrap_or(json!("peer")); }
                }
            }
        }
        out
    }
    fn hello(&self, c: &Core) -> Value {
        let spaces: Vec<Value> = self.raw["spaces"].as_array().cloned().unwrap_or_default().iter().map(|s| {
            let id = s["id"].as_str().unwrap_or("");
            let groups: Map<String, Value> = c.e.spaces.get(id).map(|sp| sp.groups.iter().map(|(g, d)| (g.clone(), json!({"u": if d.u == 0 { Value::Null } else { json!(d.u) }, "ch": d.ch}))).collect()).unwrap_or_default();
            json!({"id": id, "name": s["name"], "kind": s.get("kind").cloned().unwrap_or(Value::Null), "groups": groups, "cct": s.get("cct").cloned().unwrap_or(Value::Null)})
        }).collect();
        json!({"type": "hello", "protocol": 1, "controller": c.e.product["name"], "product": c.e.product, "station": {"id": c.e.station.0, "name": c.e.station.1}, "version": VERSION,
            "role": c.p.role, "node": self.node, "spaces": spaces, "universes": self.universes})
    }
    fn levels(&self, c: &Core, with_universes: bool) -> Value {
        let mut lv = c.e.group_levels();
        for s in c.e.spaces.values() {
            if let Some(o) = lv.get_mut(&s.id).and_then(|v| v.as_object_mut()) {
                o.insert("look".into(), json!(s.look));
                o.insert("onAir".into(), json!(s.on_air));
                o.insert("fading".into(), json!(s.fading));
                o.insert("chase".into(), json!(s.chase.as_ref().map(|x| x.name.clone())));
            }
        }
        let seq = self.level_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let mut m = json!({"type": "levels", "seq": seq, "t": num(now_ms().floor()), "station": self.station_id, "spaces": lv});
        if with_universes {
            m["universes"] = Value::Object(c.e.outputs().iter().map(|(u, o)| (u.to_string(), json!({"priority": o.priority, "data": b64_encode(&o.data)}))).collect());
        }
        m
    }
    fn full_health(&self, c: &Core) -> Value {
        let mut h = c.health.clone();
        h.insert("station".into(), json!({"id": c.e.station.0, "name": c.e.station.1}));
        h.insert("peer".into(), c.p.status(c.e.now()));
        h.insert("uptimeSec".into(), num(((now_ms() - self.started) / 1000.0).round()));
        h.insert("sacnOut".into(), match &*self.sender.lock().unwrap_or_else(|e| e.into_inner()) {
            Some(s) => { let mut o = s.stats(); o["universes"] = json!(self.universes); o["source"] = json!(s.source_name); o }
            None => json!({"disabled": true}),
        });
        h.insert("sacnIn".into(), match &self.receiver { Some(r) => {
            let mut o = json!({"sources": r.seen()});
            if let Some(e) = r.error.lock().unwrap().clone() { o["error"] = json!(e); }
            o
        } None => json!({"disabled": true}) });
        h.insert("wsClients".into(), json!(self.hub.list()));
        Value::Object(h)
    }

    // ---------- main loop ----------
    fn main_loop(self: &Arc<Self>) {
        let (mut last_levels, mut last_state, mut last_force, mut last_eval) = (0.0, 0.0, 0.0, 0.0);
        let (mut last_tsl, mut last_tsl_force) = (0.0, 0.0);
        loop {
            if STOP.load(Ordering::SeqCst) { self.shutdown(); return; }
            let t0 = std::time::Instant::now();
            let now = now_ms();
            let clients = !self.hub.is_empty();
            let any_u = clients && self.hub.any_universes();
            let (outputs, events, levels, state, looks, rig_msgs, tsl) = {
                let mut g = lock(&self.core);
                let c = &mut *g;
                // TSL: the leading copy sends each space's live look to the multiviewer; the follower stays quiet so
                // the multiviewer hears one source, and starts sending the moment it takes over.
                let tsl = if self.tsl_on && now - last_tsl >= 100.0 {
                    last_tsl = now;
                    if c.e.output_role == "leader" { Some(tsl_targets(&c.e)) } else { None }
                } else { None };
                let changed = c.e.tick();
                if now - last_eval >= 100.0 { last_eval = now; c.p.evaluate(&mut c.e); }
                let events: Vec<Value> = c.e.logs.drain(..).collect();
                // Rig edits: visualizers that asked for the patch get it again; panels are told to reload theirs.
                let notes: Vec<Value> = c.e.rig_notes.drain(..).collect();
                let rig_msgs: Vec<(Value, bool)> = if notes.is_empty() || !clients { vec![] } else {
                    let mut v = vec![(self.patch_msg(c), true)];
                    for n in notes { v.push((json!({"type": "rig", "space": n, "tag": c.e.looks_tag}), false)); }
                    v
                };
                if !rig_msgs.is_empty() { c.state_dirty = true; }
                for ev in &events {
                    if let Some(f) = c.log.as_mut() { let _ = writeln!(f, "{}", ev); }
                    c.recent.push_back(ev.clone());
                    if c.recent.len() > 500 { c.recent.pop_front(); }
                }
                if !events.is_empty() || c.e.changed || c.p.role_changed { c.state_dirty = true; }
                c.e.changed = false;
                c.p.role_changed = false;
                let looks = if c.e.looks_dirty { c.e.looks_dirty = false; serde_json::to_string_pretty(&c.e.looks).ok() } else { None };
                if c.e.rig_dirty {
                    c.e.rig_dirty = false;
                    if let Ok(r) = serde_json::to_string_pretty(&c.e.rig_state) {
                        let tmp = self.rig_file.with_extension("json.tmp");
                        if fs::write(&tmp, r).is_ok() { let _ = fs::rename(&tmp, &self.rig_file); }
                    }
                }
                let levels = if clients && ((changed && now - last_levels >= 50.0) || now - last_levels >= 1000.0) {
                    last_levels = now;
                    Some((self.levels(c, false), if any_u { Some(self.levels(c, true)) } else { None }))
                } else { None };
                let state = if clients && ((c.state_dirty && now - last_state >= 250.0) || now - last_state >= 1000.0) {
                    last_state = now; c.state_dirty = false;
                    Some(json!({"type": "state", "state": c.e.state()}))
                } else { None };
                (c.e.outputs(), events, levels, state, looks, rig_msgs, tsl)
            };
            if let Some(s) = self.sender.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                let force = now - last_force > 1000.0;
                s.send(&outputs, force);
                if force { last_force = now; }
            }
            if let Some(t) = tsl {
                let force = now - last_tsl_force > 2000.0;
                if force { last_tsl_force = now; }
                if let Some(o) = self.tsl.lock().unwrap_or_else(|e| e.into_inner()).as_mut() { o.send(&t, force); }
            }
            if let Some(l) = looks {
                let tmp = self.looks_file.with_extension("json.tmp");
                if fs::write(&tmp, l).is_ok() { let _ = fs::rename(&tmp, &self.looks_file); }
            }
            for (m, patch_only) in rig_msgs { self.hub.broadcast(&m, |o| !patch_only || o.patch); }
            for ev in events { self.hub.broadcast(&json!({"type": "event", "event": ev}), |o| o.events); }
            if let Some((plain, with_u)) = levels { self.hub.send_split(&plain, with_u.as_ref()); }
            if let Some(st) = state { self.hub.broadcast(&st, |_| true); }
            let spent = t0.elapsed();
            if spent < Duration::from_millis(25) { std::thread::sleep(Duration::from_millis(25) - spent); }
        }
    }
    fn shutdown(&self) {
        let outputs = {
            let mut c = lock(&self.core);
            c.e.log("system", json!({"message": "Stopping"}));
            let evs: Vec<Value> = c.e.logs.drain(..).collect();
            if let Some(f) = c.log.as_mut() { for ev in evs { let _ = writeln!(f, "{}", ev); } }
            c.e.outputs()
        };
        self.hub.close_all();
        if let Some(s) = self.sender.lock().unwrap_or_else(|e| e.into_inner()).as_mut() { s.close(&outputs.keys().copied().collect::<Vec<_>>()); }
        std::thread::sleep(Duration::from_millis(300));
    }

    // ---------- HTTP ----------
    fn connection(self: Arc<Self>, st: TcpStream) {
        st.set_nodelay(true).ok();
        st.set_read_timeout(Some(Duration::from_secs(60))).ok();
        let Ok(rd) = st.try_clone() else { return };
        let mut reader = BufReader::new(rd);
        let peer = st.peer_addr().map(|a| a.ip().to_string()).unwrap_or_default();
        let mut w = st;
        loop {
            let req = match read_request(&mut reader) {
                Ok(Some(mut r)) => { r.peer = peer.clone(); r }
                Ok(None) => return,
                Err(e) => { let _ = write_response(&mut w, 400, "application/json", json!({"ok": false, "message": e.to_string()}).to_string().as_bytes(), false, &[]); return; }
            };
            if req.header("upgrade").is_some() { self.upgrade(req, w); return; }
            let ka = req.keep_alive();
            let (code, ctype, body, extra) = self.handle(&req);
            let extra_ref: Vec<(&str, &str)> = extra.iter().map(|(a, b)| (*a, b.as_str())).collect();
            if write_response(&mut w, code, &ctype, &body, ka, &extra_ref).is_err() || !ka { return; }
        }
    }

    fn upgrade(self: Arc<Self>, req: Request, mut st: TcpStream) {
        let key = req.header("sec-websocket-key").map(String::from);
        let is_ws = req.header("upgrade").map(|u| u.eq_ignore_ascii_case("websocket")).unwrap_or(false);
        let Some(key) = key.filter(|_| is_ws && req.path == "/ws") else { let _ = st.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n"); return; };
        let resp = format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n", ws::accept_key(&key));
        if st.write_all(resp.as_bytes()).is_err() { return; }
        let addr = st.peer_addr().map(|a| a.ip().to_string()).unwrap_or_default();
        let Ok(id) = self.hub.add(&st, addr.clone()) else { return };
        let first = { let c = lock(&self.core); vec![self.hello(&c), json!({"type": "state", "state": c.e.state()}), self.levels(&c, false)] };
        for m in &first { self.hub.send(id, m); }
        let me = self.clone();
        ws::read_loop(st, &self.hub, id, move |msg| {
            match msg["type"].as_str() {
                Some("subscribe") => {
                    me.hub.set_opts(id, |o| {
                        if let Some(v) = msg.get("universes") { o.universes = truthy(v); }
                        if let Some(v) = msg.get("events") { o.events = truthy(v); }
                        // patch: true sends each space's patch once and turns universes on (see public/lx-fixtures.js)
                        if msg.get("patch").map(truthy).unwrap_or(false) { o.universes = true; o.patch = true; }
                    });
                    if msg.get("patch").map(truthy).unwrap_or(false) {
                        let m = { let c = lock(&me.core); me.patch_msg(&c) };
                        me.hub.send(id, &m);
                    }
                    let wu = me.hub.opts(id).map(|o| o.universes).unwrap_or(false);
                    let m = { let c = lock(&me.core); me.levels(&c, wu) };
                    me.hub.send(id, &m);
                }
                Some("render") => {
                    // A look's levels without firing it: the 3D model previews a look this way, and nothing reaches the studio.
                    let (sp, lk) = (msg["space"].as_str().unwrap_or("").to_string(), msg["look"].as_str().unwrap_or("").to_string());
                    let m = {
                        let c = lock(&me.core);
                        match c.e.render_look(&sp, &lk) {
                            Ok(u) => json!({"type": "render", "station": me.station_id, "space": sp, "look": lk,
                                "label": c.e.look_def(&sp, &lk).and_then(|d| d.label.clone()).unwrap_or_else(|| lk.clone()),
                                "universes": u.iter().map(|(k, a)| (k.to_string(), json!({"data": b64_encode(a)}))).collect::<Map<String, Value>>()}),
                            Err(e) => json!({"type": "render", "space": sp, "look": lk, "error": e}),
                        }
                    };
                    me.hub.send(id, &m);
                }
                Some("ping") => me.hub.send(id, &json!({"type": "pong", "t": num(now_ms().floor())})),
                Some("hello") => {
                    let name: String = msg["client"].as_str().map(String::from).unwrap_or_else(|| if msg["client"].is_null() { String::new() } else { msg["client"].to_string() }).chars().take(40).collect();
                    me.hub.set_name(id, name.clone());
                    lock(&me.core).e.log("ws-client", json!({"client": name, "addr": addr}));
                }
                _ => {}
            }
        });
    }

    fn handle(&self, req: &Request) -> (u16, String, Vec<u8>, Vec<(&'static str, String)>) {
        let json_out = |code: u16, v: Value| (code, "application/json".to_string(), v.to_string().into_bytes(), vec![]);
        if req.method == "OPTIONS" {
            return (204, "text/plain".into(), vec![], vec![("access-control-allow-headers", "content-type, authorization, x-lx-programmer".into()), ("access-control-allow-methods", "GET, POST".into())]);
        }
        if let Some(rest) = req.path.strip_prefix("/api/") {
            let writes = req.method == "POST" || matches!(rest, "fire" | "onair" | "panic" | "release" | "trim" | "chase" | "chase/stop");
            let programmer = self.is_programmer(req);
            if let Some(t) = &self.token {
                let good = programmer || req.header("authorization") == Some(&format!("Bearer {}", t)) || req.q("token") == Some(t.as_str());
                if writes && !good { return json_out(401, json!({"ok": false, "message": "Token required"})); }
            }
            let seg: Vec<&str> = rest.split('/').collect();
            // Programmer only: Setup (patch, groups, palettes), config, and editing looks. Operators fire looks.
            let prog_only = match (req.method.as_str(), seg.as_slice()) {
                ("GET", ["config"]) => true,
                ("GET", ["setup", "whoami"]) => false,
                ("POST", ["setup", "unlock" | "lock" | "pin"]) => false,
                (_, ["setup", ..]) => true,
                ("POST", ["spaces", _, "preview"]) => true,
                ("POST", ["spaces", _, "looks", _, "save" | "capture" | "delete" | "rollback" | "playback"]) => true,
                _ => false,
            };
            if prog_only && !programmer {
                let pin_set = lock(&self.core).e.programmer_access().is_some();
                return json_out(403, json!({"ok": false, "programmer": false, "pinSet": pin_set,
                    "message": if pin_set { "Setup is locked: enter the programmer PIN on the Setup page" } else { "Set a programmer PIN on the Setup page first" }}));
            }
            if prog_only { self.is_programmer_touch(req, true); } // a Setup request keeps the session alive
            let mut body = if req.method == "POST" { match req.json() { Ok(b) => b, Err(e) => return json_out(400, json!({"ok": false, "message": e})) } } else { json!({}) };
            if prog_only && body.is_object() { body["by"] = json!("Programmer"); } // Setup and look edits log as the programmer
            // PIN routes answer with their own status codes
            if let ("POST", ["setup", "unlock" | "lock" | "pin"]) = (req.method.as_str(), seg.as_slice()) { return self.pin_route(seg[1], req, &body); }
            return match self.route(&req.method, &seg, req, &body) {
                None => json_out(404, json!({"ok": false, "message": "No such API route"})),
                Some(Ok(Reply::Text(t))) => (200, "text/plain; charset=utf-8".into(), t.into_bytes(), vec![]),
                Some(Ok(Reply::Json(v))) => {
                    let refused = v.get("ok") == Some(&Value::Bool(false)) && v.get("refused").map(truthy).unwrap_or(false);
                    json_out(if refused { 409 } else { 200 }, v)
                }
                Some(Err(e)) => json_out(400, json!({"ok": false, "message": e})),
            };
        }
        // static files
        let mut p = if req.path == "/" { "/index.html".to_string() } else { req.path.clone() };
        if p == "/monitor" { p = "/monitor.html".into(); }
        if p == "/status" { p = "/status.html".into(); } // read-only status for anyone in the control room
        if p == "/brand/logo" { // the station's logo, from its profile
            return match self.logo_file.as_ref().and_then(|f| fs::read(f).ok().map(|d| (f, d))) {
                Some((f, d)) => (200, crate::stations::mime_of(f).into(), d, vec![]),
                None => (404, "text/plain".into(), b"No logo".to_vec(), vec![]),
            };
        }
        if p == "/setup/" { return (302, "text/plain".into(), vec![], vec![("location", "/setup".into())]); }
        if p == "/setup" { p = "/index.html".into(); } // the programmer's entry: same panel, opens on the unlock page
        if p.split(['/', '\\']).any(|s| s == "..") { return (403, "text/plain".into(), b"Forbidden".to_vec(), vec![]); }
        let file = if p == "/engine.js" { self.root.join("src/engine.js") } else { self.root.join("public").join(p.trim_start_matches('/')) };
        match fs::read(&file) {
            Ok(data) => {
                let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("");
                let mime = match ext { "html" => "text/html; charset=utf-8", "js" => "text/javascript; charset=utf-8", "css" => "text/css", "json" => "application/json",
                    "svg" => "image/svg+xml", "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "webp" => "image/webp", _ => "application/octet-stream" };
                (200, mime.into(), data, vec![])
            }
            Err(_) => (404, "text/plain".into(), b"Not found".to_vec(), vec![]),
        }
    }

    /// Is this request from an unlocked Setup tab? touch: keep the session alive (Setup requests only).
    fn is_programmer_touch(&self, req: &Request, touch: bool) -> bool {
        let Some(t) = req.header("x-lx-programmer") else { return false };
        let now = now_ms();
        let mut ss = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        match ss.get(t).copied() {
            Some(exp) if exp >= now => { if touch { ss.insert(t.to_string(), now + self.prog_timeout_ms); } true }
            Some(_) => { ss.remove(t); false }
            None => false,
        }
    }
    fn is_programmer(&self, req: &Request) -> bool { self.is_programmer_touch(req, false) }
    fn new_session(&self) -> String {
        let t = crate::access::random_hex(24);
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(t.clone(), now_ms() + self.prog_timeout_ms);
        t
    }
    /// Wrong PINs from this address in the last minute (five lock it out for a minute).
    fn pin_tries(&self, addr: &str) -> usize {
        let now = now_ms();
        let mut bad = self.bad_pins.lock().unwrap_or_else(|e| e.into_inner());
        let t = bad.entry(addr.to_string()).or_default();
        t.retain(|x| now - x < 60000.0);
        t.len()
    }
    fn wrong_pin(&self, addr: &str) { self.bad_pins.lock().unwrap_or_else(|e| e.into_inner()).entry(addr.to_string()).or_default().push(now_ms()); }
    /// Unlock with the PIN, lock, or set/change the PIN (first time: anyone at /setup; after: unlocked, with the current PIN).
    fn pin_route(&self, what: &str, req: &Request, b: &Value) -> (u16, String, Vec<u8>, Vec<(&'static str, String)>) {
        let out = |code: u16, v: Value| (code, "application/json".to_string(), v.to_string().into_bytes(), vec![]);
        let mins = self.prog_timeout_ms / 60000.0;
        let addr = req.peer.clone();
        let rec = lock(&self.core).e.programmer_access().cloned();
        let pin = b["pin"].as_str().unwrap_or("");
        match what {
            "lock" => {
                if let Some(t) = req.header("x-lx-programmer") {
                    if self.sessions.lock().unwrap_or_else(|e| e.into_inner()).remove(t).is_some() { lock(&self.core).e.log("setup", json!({"by": "Programmer", "message": "Setup locked"})); }
                }
                out(200, json!({"ok": true}))
            }
            "unlock" => {
                if rec.is_none() { return out(200, json!({"ok": false, "pinSet": false, "message": "No programmer PIN yet: set one first"})); }
                if self.pin_tries(&addr) >= 5 { return out(429, json!({"ok": false, "message": "Too many wrong PINs. Wait a minute."})); }
                if !crate::access::pin_ok(rec.as_ref(), pin) {
                    self.wrong_pin(&addr);
                    lock(&self.core).e.log("refused", json!({"message": format!("Wrong programmer PIN from {}", addr), "by": "setup"}));
                    return out(403, json!({"ok": false, "programmer": false, "message": "Wrong PIN"}));
                }
                self.bad_pins.lock().unwrap_or_else(|e| e.into_inner()).remove(&addr);
                lock(&self.core).e.log("setup", json!({"by": "Programmer", "message": format!("Setup unlocked from {}", addr)}));
                out(200, json!({"ok": true, "programmer": true, "session": self.new_session(), "timeoutMin": mins}))
            }
            _ => {
                let had = rec.is_some();
                if had {
                    if !self.is_programmer_touch(req, true) { return out(403, json!({"ok": false, "programmer": false, "message": "Unlock Setup first"})); }
                    if self.pin_tries(&addr) >= 5 { return out(429, json!({"ok": false, "message": "Too many wrong PINs. Wait a minute."})); }
                    if !crate::access::pin_ok(rec.as_ref(), b["current"].as_str().unwrap_or("")) { self.wrong_pin(&addr); return out(200, json!({"ok": false, "message": "The current PIN is wrong"})); }
                }
                if !crate::access::pin_shape(pin) { return out(200, json!({"ok": false, "message": "A PIN is 4 to 12 characters, no spaces"})); }
                match self.submit(json!({"op": "programmerPin", "access": crate::access::pin_record(pin), "source": "panel", "by": "Programmer"})) {
                    Ok(r) if r["ok"] == false => out(200, r),
                    Ok(_) => {
                        let mut v = json!({"ok": true, "message": if had { "PIN changed" } else { "PIN set" }});
                        if !had { v["programmer"] = json!(true); v["session"] = json!(self.new_session()); v["timeoutMin"] = json!(mins); }
                        out(200, v)
                    }
                    Err(e) => out(400, json!({"ok": false, "message": e})),
                }
            }
        }
    }
    fn route(&self, method: &str, seg: &[&str], req: &Request, b: &Value) -> Option<Out> {
        let by = |d: &str| json!(s60(b.get("by"), d));
        let qby = || json!(s60(req.q("by").map(|s| Value::String(s.into())).as_ref(), "companion"));
        let panel_src = || json!(if b["source"] == "companion" { "companion" } else { "panel" });
        let ov = || json!(truthy(&b["override"]));
        let q1 = |k: &str| json!(req.q(k) == Some("1"));
        let qs = |k: &str| req.q(k).map(|s| json!(s)).unwrap_or(Value::Null);
        let hit = || self.hit_space.clone().map(Value::String).unwrap_or(Value::Null);
        let sub = |c: Value| -> Option<Out> { Some(self.submit(c).map(Reply::Json)) };
        Some(match (method, seg) {
            ("GET", ["state"]) => {
                let c = lock(&self.core);
                let mut s = c.e.state();
                s["node"] = json!(self.node);
                s["peer"] = c.p.status(c.e.now());
                ok(s)
            }
            ("GET", ["levels"]) => { let c = lock(&self.core); ok(self.levels(&c, req.q("universes") == Some("1"))) }
            ("GET", ["health"]) => { let c = lock(&self.core); ok(self.full_health(&c)) }
            ("GET", ["log"]) => {
                let n = req.q("n").and_then(|n| n.parse::<usize>().ok()).unwrap_or(200).min(500);
                let c = lock(&self.core);
                let skip = c.recent.len().saturating_sub(n);
                ok(Value::Array(c.recent.iter().skip(skip).cloned().collect()))
            }
            ("GET", ["config"]) => {
                let c = lock(&self.core);
                let mut h = self.hello(&c);
                let mut ctl = self.raw.get("controller").cloned().unwrap_or(json!({}));
                if let Some(o) = ctl.as_object_mut() { o.remove("redundancy"); }
                let spaces: Vec<Value> = self.raw["spaces"].as_array().cloned().unwrap_or_default().iter().map(|s| {
                    let id = s["id"].as_str().unwrap_or("");
                    json!({"id": id, "name": s["name"], "priority": s.get("priority").cloned().unwrap_or(json!(150)),
                        "idleShutoffMin": s.get("idleShutoffMin").cloned().unwrap_or(json!(0)),
                        "universes": c.e.spaces.get(id).map(|x| x.universes.clone()).unwrap_or_default(),
                        "looks": s.get("looks").and_then(|l| l.as_object()).map(|l| l.len()).unwrap_or(0)})
                }).collect();
                if let Some(o) = h.as_object_mut() {
                    o.insert("triggers".into(), self.raw.get("triggers").cloned().unwrap_or(json!({})));
                    o.insert("controllerCfg".into(), ctl);
                    o.insert("spaces".into(), Value::Array(spaces));
                }
                ok(h)
            }
            ("GET", ["looks", sp, lk]) => { let c = lock(&self.core); ok(c.e.look_def(sp, lk).map(|d| serde_json::to_value(d).unwrap()).unwrap_or(json!({"error": "not found"}))) }
            ("GET", ["spaces", id, "patch"]) => {
                let c = lock(&self.core);
                match self.space_patch(&c, id) { Some(p) => ok(p), None => return Some(Err(format!("Unknown space: {}", id))) }
            }
            ("GET", ["looks", sp, lk, "history"]) => { let c = lock(&self.core); ok(c.e.history(sp, lk).unwrap_or(json!({"error": "not found"}))) }
            ("GET", ["peer"]) => { let c = lock(&self.core); ok(c.p.status(c.e.now())) }

            // Setup (programmer): patch, groups, palettes, universe priorities.
            ("GET", ["setup", "whoami"]) => ok(json!({"ok": true, "programmer": self.is_programmer(req), "enabled": true, "pinSet": lock(&self.core).e.programmer_access().is_some(), "timeoutMin": self.prog_timeout_ms / 60000.0})),
            ("GET", ["setup", id, "rig"]) => return Some(lock(&self.core).e.rig_view(id).map(Reply::Json)),
            ("GET", ["setup", "tsl"]) => {
                let st = self.tsl.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|t| Value::Object(t.status.clone())).unwrap_or(json!({}));
                let c = lock(&self.core);
                ok(json!({"ok": true, "spaces": Value::Object(c.e.tsl_configs()), "status": st, "sending": c.e.output_role == "leader"}))
            }
            ("POST", ["setup", "tsl", sp]) => return sub(json!({"op": "tsl", "space": sp, "tsl": b.get("tsl").cloned().unwrap_or(Value::Null), "source": "panel", "by": "Programmer"})),
            ("GET", ["setup", "universes"]) => ok(json!({"ok": true, "priorities": Value::Object(lock(&self.core).e.universe_priorities())})),
            ("POST", ["setup", "universe", u, "priority"]) => return sub(json!({"op": "universePriority", "universe": u.parse::<i64>().unwrap_or(0), "priority": b["priority"], "source": "panel", "by": "Programmer"})),
            // What an edit would affect, without making it: the confirm dialogs ask this first.
            ("POST", ["setup", id, "check", action]) => { let mut a = b.get("args").filter(|v| v.is_object()).cloned().unwrap_or(json!({})); a["check"] = json!(true); return Some(lock(&self.core).e.edit_rig(id, action, &a, "Programmer", false).map(Reply::Json)) }
            ("POST", ["setup", id, "reset"]) => return sub(json!({"op": "rig", "space": id, "action": "reset", "args": {}, "override": truthy(&b["override"]), "source": "panel", "by": "Programmer"})),
            ("POST", ["setup", id, action]) => {
                if !["addFixture", "editFixture", "deleteFixture", "createGroup", "editGroup", "deleteGroup", "assign", "unassign", "savePalette", "deletePalette"].contains(action) { return Some(Err(format!("Unknown setup action {}", action))); }
                let mut a = b.get("args").filter(|v| v.is_object()).cloned().unwrap_or_else(|| b.clone());
                if let Some(o) = a.as_object_mut() { o.remove("override"); o.remove("by"); }
                return sub(json!({"op": "rig", "space": id, "action": action, "args": a, "override": truthy(&b["override"]), "source": "panel", "by": "Programmer"}));
            }

            ("POST", ["spaces", id, "fire"]) => return sub(cmd(vec![("op", json!("fire")), ("space", json!(id)), ("look", b["look"].clone()), ("fade", b["fade"].clone()), ("override", ov()), ("source", panel_src()), ("by", by("panel"))])),
            ("POST", ["spaces", id, "onair"]) => return sub(cmd(vec![("op", json!("onair")), ("space", json!(id)), ("on", json!(truthy(&b["on"]))), ("source", json!("panel")), ("by", by("panel"))])),
            ("POST", ["spaces", id, "panic"]) => return sub(cmd(vec![("op", json!("panic")), ("space", json!(id)), ("source", json!("panel")), ("by", by("panel"))])),
            ("POST", ["spaces", id, "release"]) => return sub(cmd(vec![("op", json!("release")), ("space", json!(id)), ("source", json!("panel")), ("by", by("panel"))])),
            ("POST", ["panic"]) => return sub(cmd(vec![("op", json!("panic")), ("space", json!("all")), ("source", json!("panel")), ("by", by("panel"))])),
            ("POST", ["release"]) => return sub(cmd(vec![("op", json!("release")), ("space", json!("all")), ("source", json!("panel")), ("by", by("panel"))])),
            ("POST", ["spaces", id, "trim"]) => return sub(cmd(vec![("op", json!("trim")), ("space", json!(id)), ("group", b["group"].clone()), ("value", b["value"].clone()), ("by", by("panel"))])),
            ("POST", ["spaces", id, "cct"]) => return sub(cmd(vec![("op", json!("cct")), ("space", json!(id)), ("kelvin", b["kelvin"].clone()), ("by", by("panel"))])),
            ("POST", ["cct"]) => return sub(cmd(vec![("op", json!("cctAll")), ("kelvin", b["kelvin"].clone()), ("by", by("panel"))])),
            ("POST", ["spaces", id, "sensor"]) => return sub(cmd(vec![("op", json!("sensor")), ("space", json!(id)), ("lux", b["lux"].clone()), ("by", by("sensor"))])),
            ("POST", ["spaces", id, "sensor-mode"]) => {
                let mode = cmd(vec![("auto", b["auto"].clone()), ("hold", b["hold"].clone()), ("trim", b["trim"].clone()), ("floor", b["floor"].clone()), ("ceiling", b["ceiling"].clone())]);
                return sub(cmd(vec![("op", json!("sensorMode")), ("space", json!(id)), ("mode", mode), ("source", json!("panel")), ("override", ov()), ("by", by("panel"))]));
            }
            ("POST", ["spaces", id, "keep-on"]) => return sub(cmd(vec![("op", json!("keepOn")), ("space", json!(id)), ("by", by("panel"))])),
            ("POST", ["spaces", id, "link"]) => {
                let to = if truthy(&b["to"]) { b["to"].clone() } else { Value::Null };
                return sub(json!({"op": "link", "space": id, "to": to, "by": by("panel")}));
            }
            ("POST", ["spaces", id, "looks", lk, "save"]) => return sub(if truthy(&b["def"]) {
                json!({"op": "saveLook", "space": id, "look": lk, "def": b["def"], "note": if truthy(&b["note"]) { b["note"].clone() } else { json!("") }, "by": by("panel")})
            } else {
                cmd(vec![("op", json!("saveCurrent")), ("space", json!(id)), ("look", json!(lk)), ("label", b["label"].clone()), ("note", b["note"].clone()), ("by", by("panel"))])
            }),
            ("POST", ["spaces", id, "looks", lk, "playback"]) => {
                let mut c = json!({"op": "lookPlayback", "space": id, "look": lk, "by": "Programmer"});
                if let Some(p) = b.get("priority") { c["priority"] = p.clone(); }
                if let Some(i) = b.get("intensity") { c["intensity"] = i.clone(); }
                return sub(c);
            }
            ("POST", ["spaces", id, "looks", lk, "capture"]) => {
                let Some(rx) = &self.receiver else { return Some(Err("sACN input is off".into())) };
                let us = { let c = lock(&self.core); match c.e.space(id) { Ok(s) => s.universes.clone(), Err(e) => return Some(Err(e)) } };
                let frames: Map<String, Value> = rx.snapshot(&us).into_iter().map(|(u, f)| (u.to_string(), json!(b64_encode(&f)))).collect();
                return sub(cmd(vec![("op", json!("capture")), ("space", json!(id)), ("look", json!(lk)), ("label", b["label"].clone()), ("by", by("panel")), ("frames", Value::Object(frames))]));
            }
            ("POST", ["spaces", id, "looks", lk, "delete"]) => return sub(cmd(vec![("op", json!("deleteLook")), ("space", json!(id)), ("look", json!(lk)), ("by", by("panel"))])),
            ("POST", ["spaces", id, "preview"]) => return sub(cmd(vec![("op", json!("preview")), ("space", json!(id)), ("def", b["def"].clone()), ("override", ov()), ("source", json!("panel")), ("by", by("panel"))])),
            ("POST", ["spaces", id, "looks", lk, "rollback"]) => return sub(cmd(vec![("op", json!("rollback")), ("space", json!(id)), ("look", json!(lk)), ("version", b["version"].clone()), ("by", by("panel"))])),
            ("POST", ["spaces", id, "chase"]) => return sub(cmd(vec![("op", json!("chase")), ("space", json!(id)), ("chase", b["chase"].clone()), ("loop", b["loop"].clone()), ("override", ov()), ("source", panel_src()), ("by", by("panel"))])),
            ("POST", ["spaces", id, "chase", "stop"]) => return sub(cmd(vec![("op", json!("stopChase")), ("space", json!(id)), ("override", ov()), ("source", panel_src()), ("by", by("panel"))])),
            ("POST", ["closure", n]) => {
                let n: f64 = n.parse().unwrap_or(f64::NAN);
                return sub(json!({"op": "closure", "n": num(n), "state": if b["state"] == "open" { "open" } else { "close" }, "source": "closure", "by": by("closure-http")}));
            }
            ("POST", ["rosstalk"]) => {
                let text = match &b["text"] { Value::String(s) => s.clone(), Value::Null => String::new(), v if !truthy(v) => String::new(), v => v.to_string() };
                return sub(json!({"op": "rosstalk", "text": text, "source": "rosstalk", "by": by("rosstalk-http")}));
            }

            // copy to copy
            ("POST", ["peer", "sync"]) => { let mut g = lock(&self.core); let c = &mut *g; ok(c.p.handle_sync(&mut c.e, b)) }
            ("POST", ["peer", "apply"]) => { let mut g = lock(&self.core); let c = &mut *g; c.p.handle_apply(&mut c.e, b).map(Reply::Json) }
            ("POST", ["peer", "promote"]) => { let mut g = lock(&self.core); let c = &mut *g; ok(c.p.handle_promote(&mut c.e, b)) }
            ("POST", ["peer", "handover"]) => ok(self.handover(s60(b.get("by"), "panel"))),

            // Companion-friendly GETs (Generic HTTP module, "GET" action): one URL per button.
            ("GET", ["fire"]) => return sub(cmd(vec![("op", json!("fire")), ("space", qs("space")), ("look", qs("look")), ("override", q1("override")), ("source", json!("companion")), ("by", qby())])),
            ("GET", ["onair"]) => return sub(cmd(vec![("op", json!("onair")), ("space", qs("space")), ("on", q1("on")), ("source", json!("companion")), ("by", qby())])),
            ("GET", ["panic"]) => return sub(json!({"op": "panic", "space": req.q("space").filter(|s| !s.is_empty()).unwrap_or("all"), "source": "companion", "by": qby()})),
            ("GET", ["release"]) => return sub(json!({"op": "release", "space": req.q("space").filter(|s| !s.is_empty()).unwrap_or("all"), "source": "companion", "by": qby()})),
            ("GET", ["trim"]) => {
                let step: f64 = req.q("step").filter(|s| !s.is_empty()).map(|s| s.parse().unwrap_or(f64::NAN)).unwrap_or(0.0);
                return sub(cmd(vec![("op", json!("trimStep")), ("space", qs("space")), ("group", qs("group")), ("step", num(step)), ("by", qby())]));
            }
            ("GET", ["chase"]) => {
                let space = req.q("space").filter(|s| !s.is_empty()).map(|s| json!(s)).unwrap_or_else(hit);
                let lp = if req.has("loop") { q1("loop") } else { Value::Null };
                return sub(cmd(vec![("op", json!("chase")), ("space", space), ("chase", qs("chase")), ("override", q1("override")), ("loop", lp), ("source", json!("companion")), ("by", qby())]));
            }
            ("GET", ["chase", "stop"]) => {
                let space = req.q("space").filter(|s| !s.is_empty()).map(|s| json!(s)).unwrap_or_else(hit);
                return sub(cmd(vec![("op", json!("stopChase")), ("space", space), ("override", q1("override")), ("source", json!("companion")), ("by", qby())]));
            }
            // Shared rundown: the cue list every panel, the Stream Deck and PCR triggers use. GO fires NEXT and moves it on.
            ("GET", ["rundown"]) => { let c = lock(&self.core); ok(c.e.rundown_state()) }
            ("POST", ["rundown"]) => return sub(cmd(vec![("op", json!("rundown")), ("rows", b["rows"].clone()), ("source", json!("panel")), ("by", by("panel"))])),
            ("POST", ["rundown", "cue"]) => return sub(cmd(vec![("op", json!("rundownCue")), ("row", b["row"].clone()), ("step", b["step"].clone()), ("source", json!("panel")), ("by", by("panel"))])),
            ("POST", ["rundown", "go"]) => return sub(cmd(vec![("op", json!("rundownGo")), ("row", b["row"].clone()), ("override", ov()), ("source", panel_src()), ("by", by("panel"))])),
            ("GET", ["rundown", "go"]) => {
                let row = req.q("row").filter(|s| !s.is_empty()).and_then(|s| s.parse::<f64>().ok()).map(num).unwrap_or(Value::Null);
                return sub(cmd(vec![("op", json!("rundownGo")), ("row", row), ("override", q1("override")), ("source", json!("companion")), ("by", qby())]));
            }
            ("GET", ["rundown", "next"]) => return sub(cmd(vec![("op", json!("rundownCue")), ("step", json!(1)), ("source", json!("companion")), ("by", qby())])),
            ("GET", ["rundown", "back"]) => return sub(cmd(vec![("op", json!("rundownCue")), ("step", json!(-1)), ("source", json!("companion")), ("by", qby())])),
            ("GET", ["companion-rundown"]) => {
                let c = lock(&self.core);
                let r = c.e.rundown_state();
                let n = r["next"].as_u64().unwrap_or(0) as usize;
                Ok(Reply::Text(match r["rows"].as_array().and_then(|a| a.get(n)) {
                    Some(x) => {
                        let (sp, lk) = (x["space"].as_str().unwrap_or(""), x["look"].as_str().unwrap_or(""));
                        let label = c.e.look_def(sp, lk).and_then(|d| d.label.clone()).filter(|l| !l.is_empty()).unwrap_or_else(|| lk.to_string());
                        format!("NEXT {}: {}", n + 1, label)
                    }
                    None => "NO RUNDOWN".into(),
                }))
            }
            // Companion feedback (no PIN): vars is every space's live look, on air, work light and hit as flat JSON for
            // Generic HTTP's JSON variables; tally?space=main&look=night answers 1 while it is live (look, or fx=, or
            // what=onair|panic), so a key stays lit for a look fired from the switcher or the panel too.
            ("GET", ["companion", "vars"]) => ok(companion_vars(&lock(&self.core).e.state())),
            ("GET", ["companion", "tally"]) => {
                let st = lock(&self.core).e.state();
                let sp = req.q("space").filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| studio_of(&st)["id"].as_str().unwrap_or("").to_string());
                let fx = req.q("fx").filter(|s| !s.is_empty());
                let kind = if fx.is_some() { "fx" } else { match req.q("what") { Some("onair") => "onair", Some("panic") => "panic", _ => "look" } };
                let name = fx.or_else(|| req.q("look")).unwrap_or("");
                match tally(&st, &sp, name, kind) { Some(n) => Ok(Reply::Text(n.to_string())), None => return Some(Err("Unknown space".into())) }
            }
            ("GET", ["triggers"]) => {
                let n = req.q("n").and_then(|x| x.parse::<f64>().ok()).filter(|x| x.is_finite()).unwrap_or(100.0) as i64;
                ok(json!(lock(&self.core).e.triggers(n, req.q("source").filter(|s| !s.is_empty()))))
            }
            ("GET", ["status"]) => ok(self.status(req.q("n").and_then(|x| x.parse::<f64>().ok()).filter(|x| x.is_finite()).unwrap_or(50.0) as i64)),
            ("GET", ["companion", id]) => {
                let st = lock(&self.core).e.state();
                let Some(s) = st["spaces"].as_array().and_then(|a| a.iter().find(|x| x["id"] == *id)).cloned() else { return Some(Err("Unknown space".into())) };
                let label = if truthy(&s["panic"]) { "WORK LIGHT".to_string() } else { s["lookLabel"].as_str().filter(|l| !l.is_empty()).unwrap_or("Off").to_string() };
                let air = if truthy(&s["onAir"]) { " · ON AIR" } else { "" };
                let rem = s["chase"].get("remainingSec").filter(|v| !v.is_null()).map(|v| format!(" · {}s", v)).unwrap_or_default();
                Ok(Reply::Text(format!("{}{}{}", label, air, rem)))
            }
            // Stream Deck Studio dials: turn moves a pointer (nothing changes on air), push fires it.
            ("GET", ["dial"]) => {
                let Some(d) = req.q("dial").filter(|s| !s.is_empty()).map(|s| s.chars().take(40).collect::<String>()) else { return Some(Err("dial is required".into())) };
                let step: f64 = req.q("step").filter(|s| !s.is_empty()).map(|s| s.parse().unwrap_or(0.0)).unwrap_or(0.0);
                let st = lock(&self.core).e.state();
                let mut dm = self.dials.lock().unwrap_or_else(|e| e.into_inner());
                let (pos, item) = dial_step(&st, &d, dm.get(&d).copied(), step as i64);
                match pos { Some(p) => { dm.insert(d, p); } None => { dm.remove(&d); } }
                Ok(Reply::Text(dial_text(&item)))
            }
            ("GET", ["dial", "push"]) => {
                let Some(d) = req.q("dial").filter(|s| !s.is_empty()).map(|s| s.chars().take(40).collect::<String>()) else { return Some(Err("dial is required".into())) };
                let st = lock(&self.core).e.state();
                let (pos, item) = { let mut dm = self.dials.lock().unwrap_or_else(|e| e.into_inner()); let r = dial_step(&st, &d, dm.get(&d).copied(), 0); if let Some(p) = r.0 { dm.insert(d.clone(), p); } r };
                let _ = pos;
                let Some(it) = item else { return Some(Err("Nothing to fire on that dial".into())) };
                return sub(cmd(vec![("op", json!("fire")), ("space", json!(it.space)), ("look", json!(it.look)), ("override", q1("override")), ("source", json!("companion")), ("by", qby())]));
            }
            ("GET", ["companion-dial", d]) => {
                let st = lock(&self.core).e.state();
                let cur = self.dials.lock().unwrap_or_else(|e| e.into_inner()).get(*d).copied();
                Ok(Reply::Text(dial_text(&dial_step(&st, d, cur, 0).1)))
            }
            ("GET", ["companion-peer"]) => {
                let c = lock(&self.core);
                let st = c.p.status(c.e.now());
                Ok(Reply::Text(if truthy(&st["standalone"]) { format!("{} single", self.node) } else {
                    let peer = if truthy(&st["peer"]["ok"]) { st["peer"]["role"].as_str().filter(|r| !r.is_empty()).unwrap_or("?").to_string() } else { "DOWN".into() };
                    format!("{} {} · peer {}", self.node, st["role"].as_str().unwrap_or("").to_uppercase(), peer)
                }))
            }
            _ => return None,
        })
    }
}


// ---------- Stream Deck Studio dials (same rules as public/v2/deckmap.js) ----------
#[derive(Clone, Debug)]
struct DialItem { space: String, look: String, label: String, live: bool }

fn dial_list(st: &Value, dial: &str) -> Vec<DialItem> {
    let spaces = st["spaces"].as_array().cloned().unwrap_or_default();
    let Some(studio) = spaces.iter().find(|s| s["id"] == st["panel"]["studio"]).or_else(|| spaces.first()).cloned() else { return vec![] };
    let names = |v: &Value| -> Vec<String> { v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default() };
    let looks = |s: &Value| -> Vec<(String, String)> { s["looks"].as_array().map(|a| a.iter().map(|l| (l["name"].as_str().unwrap_or("").to_string(), l["label"].as_str().unwrap_or("").to_string())).collect()).unwrap_or_default() };
    let label = |s: &Value, n: &str| looks(s).into_iter().find(|(k, _)| k == n).map(|(_, l)| if l.is_empty() { n.to_string() } else { l }).unwrap_or_else(|| n.to_string());
    if dial == "studio" {
        let stack = names(&studio["stack"]);
        let live = |n: &str| if !stack.is_empty() { stack.iter().any(|x| x == n) } else { studio["look"].as_str() == Some(n) };
        let (dp, sp) = (names(&studio["dayparts"]), names(&studio["specials"]));
        let list: Vec<String> = if !dp.is_empty() || !sp.is_empty() { dp.into_iter().chain(sp).collect() } else { looks(&studio).into_iter().map(|(k, _)| k).filter(|k| k != "off").collect() };
        let have = looks(&studio);
        let sid = studio["id"].as_str().unwrap_or("").to_string();
        return list.into_iter().filter(|n| have.iter().any(|(k, _)| k == n)).map(|n| DialItem { space: sid.clone(), label: label(&studio, &n), live: live(&n), look: n }).collect();
    }
    let mut out = vec![];
    for b in spaces.iter().filter(|s| if dial == "b" { s["id"] != studio["id"] } else { s["id"] == dial }) {
        let bid = b["id"].as_str().unwrap_or("").to_string();
        let bname = b["name"].as_str().unwrap_or("").to_string();
        let ls = looks(b);
        for (k, l) in ls.iter().filter(|(k, _)| k != "off").chain(ls.iter().filter(|(k, _)| k == "off")) {
            let lab = if l.is_empty() { k.clone() } else { l.clone() };
            out.push(DialItem { space: bid.clone(), look: k.clone(), label: format!("{} {}", bname, lab), live: b["look"].as_str() == Some(k.as_str()) && k != "off" });
        }
    }
    out
}

fn dial_step(st: &Value, dial: &str, pos: Option<usize>, step: i64) -> (Option<usize>, Option<DialItem>) {
    let l = dial_list(st, dial);
    if l.is_empty() { return (None, None); }
    let n = l.len() as i64;
    let mut i: i64 = match pos { Some(p) if (p as i64) < n => p as i64, _ => match l.iter().position(|x| x.live) { Some(p) => p as i64, None => if step > 0 { -1 } else { 0 } } };
    i = ((i + step) % n + n) % n;
    (Some(i as usize), Some(l[i as usize].clone()))
}

fn dial_text(item: &Option<DialItem>) -> String {
    match item { None => "-".into(), Some(x) => format!("{}{}", x.label, if x.live { " · LIVE" } else { "" }) }
}

// ---------- TSL and Companion feedback (same as src/server.js and public/v2/deckmap.js) ----------
fn tsl_targets(e: &Engine) -> Vec<(String, Value, crate::tsl::Umd)> {
    let st = e.state();
    st["spaces"].as_array().map(|a| a.iter().filter_map(|s| {
        let id = s["id"].as_str()?;
        let c = e.tsl_config(id)?;
        if c["protocol"] == "off" || c["host"].as_str().map(|h| h.is_empty()).unwrap_or(true) { return None; }
        let u = crate::tsl::umd_for(s, &c);
        Some((id.to_string(), c, u))
    }).collect()).unwrap_or_default()
}
fn studio_of(st: &Value) -> Value {
    let spaces = st["spaces"].as_array().cloned().unwrap_or_default();
    spaces.iter().find(|s| s["id"] == st["panel"]["studio"]).or_else(|| spaces.first()).cloned().unwrap_or(Value::Null)
}
fn is_live(s: &Value, n: &str) -> bool {
    match s["stack"].as_array().filter(|a| !a.is_empty()) { Some(a) => a.iter().any(|x| x.as_str() == Some(n)), None => s["look"].as_str() == Some(n) }
}
fn companion_vars(st: &Value) -> Value {
    let mut v = Map::new();
    for s in st["spaces"].as_array().cloned().unwrap_or_default() {
        let id = s["id"].as_str().unwrap_or("");
        let look = s["look"].as_str().unwrap_or("");
        let label_of = |n: &str| s["looks"].as_array().and_then(|a| a.iter().find(|l| l["name"].as_str() == Some(n))).and_then(|l| l["label"].as_str()).filter(|l| !l.is_empty()).unwrap_or(n).to_string();
        let panic = truthy(&s["panic"]);
        v.insert(format!("{id}_look"), json!(look));
        v.insert(format!("{id}_label"), json!(if panic { "WORK LIGHT".to_string() } else if s["chase"].is_object() { format!("FX {}", s["chase"]["label"].as_str().unwrap_or("")) }
            else if !look.is_empty() && look != "off" { s["lookLabel"].as_str().filter(|l| !l.is_empty()).map(String::from).unwrap_or_else(|| label_of(look)) } else { "OFF".into() }));
        let live: Vec<String> = match s["stack"].as_array().filter(|a| !a.is_empty()) { Some(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(), None => if look.is_empty() { vec![] } else { vec![look.to_string()] } };
        v.insert(format!("{id}_live"), json!(live.join("+")));
        v.insert(format!("{id}_onair"), json!(if truthy(&s["onAir"]) { 1 } else { 0 }));
        v.insert(format!("{id}_panic"), json!(if panic { 1 } else { 0 }));
        v.insert(format!("{id}_fx"), json!(s["chase"]["name"].as_str().unwrap_or("")));
        v.insert(format!("{id}_fx_sec"), s["chase"].get("remainingSec").filter(|x| !x.is_null()).cloned().unwrap_or(json!("")));
        for l in s["looks"].as_array().cloned().unwrap_or_default() {
            let n = l["name"].as_str().unwrap_or("");
            v.insert(format!("{id}__{n}"), json!(if !panic && is_live(&s, n) && n != "off" { 1 } else { 0 }));
        }
        for x in s["hits"].as_array().cloned().unwrap_or_default() {
            let n = x["name"].as_str().unwrap_or("");
            v.insert(format!("{id}__fx_{n}"), json!(if s["chase"]["name"].as_str() == Some(n) { 1 } else { 0 }));
        }
    }
    Value::Object(v)
}
fn tally(st: &Value, space: &str, name: &str, kind: &str) -> Option<u8> {
    let s = st["spaces"].as_array()?.iter().find(|s| s["id"].as_str() == Some(space))?;
    Some(match kind {
        "fx" => (s["chase"]["name"].as_str() == Some(name)) as u8,
        "onair" => truthy(&s["onAir"]) as u8,
        "panic" => truthy(&s["panic"]) as u8,
        _ => (!truthy(&s["panic"]) && name != "off" && is_live(s, name)) as u8,
    })
}
