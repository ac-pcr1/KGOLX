//! TSL UMD tally out (same as src/tsl.js): each space's live look as under-monitor text on the multiviewer, with
//! tallies for on air, live and the work light. TSL 3.1 (18-byte packets, 16 characters) and TSL 5.0 (UTF-16,
//! any length), over UDP or TCP. The encoders are pure; TslOut keeps the sockets and sends on change plus a refresh.
use crate::util::{now_ms, num};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::{TcpStream, ToSocketAddrs, UdpSocket};
use std::time::Duration;

pub const OFF: u8 = 0;
pub const RED: u8 = 1;
pub const GREEN: u8 = 2;
pub const AMBER: u8 = 3;

#[derive(Debug, Clone, PartialEq)]
pub struct Umd { pub text: String, pub left: u8, pub right: u8, pub text_tally: u8, pub on_air: bool, pub live: bool, pub panic: bool }

fn s<'a>(v: &'a Value, k: &str) -> &'a str { v.get(k).and_then(|x| x.as_str()).unwrap_or("") }
fn t(v: &Value, k: &str) -> bool { v.get(k).map(crate::util::truthy).unwrap_or(false) }

/// What a space shows (sp is one space from Engine::state()): text, and tallies (left = on air red, right = live
/// green or work light amber).
pub fn umd_for(sp: &Value, cfg: &Value) -> Umd {
    let look = s(sp, "look");
    let live = !look.is_empty() && look != "off";
    let chase = sp.get("chase").filter(|c| c.is_object());
    let panic = t(sp, "panic");
    let on_air = t(sp, "onAir");
    let what = if panic { "WORK LIGHT".to_string() }
        else if let Some(c) = chase { format!("FX {}", crate::rigedit::js_str(c.get("label"))) }
        else if live { sp.get("lookLabel").filter(|l| crate::util::truthy(l)).map(|l| crate::rigedit::js_str(Some(l))).unwrap_or_else(|| look.to_string()) }
        else { "OFF".into() };
    let prefix = match cfg.get("label") { Some(Value::Null) | None => s(sp, "name").to_string(), Some(l) => { let l = crate::rigedit::js_str(Some(l)); if l.is_empty() { s(sp, "name").to_string() } else { l } } };
    let text = (if prefix.is_empty() { what } else { format!("{}: {}", prefix, what) }).to_uppercase();
    let left = if on_air { RED } else { OFF };
    let right = if panic { AMBER } else if live || chase.is_some() { GREEN } else { OFF };
    Umd { text, left, right, text_tally: if on_air { RED } else { right }, on_air, live: live || chase.is_some(), panic }
}

/// Plain ASCII for TSL 3.1: accented Latin letters lose their accents, anything else non-printable goes.
pub fn ascii(s: &str) -> String {
    const FROM: &str = "ÀÁÂÃÄÅàáâãäåÇçÈÉÊËèéêëÌÍÎÏìíîïÑñÒÓÔÕÖØòóôõöøÙÚÛÜùúûüÝýÿ";
    const TO: &str = "AAAAAAaaaaaaCcEEEEeeeeIIIIiiiiNnOOOOOOooooooUUUUuuuuYyy";
    s.chars().filter_map(|c| {
        if (' '..='~').contains(&c) { return Some(c); }
        FROM.chars().position(|x| x == c).and_then(|i| TO.chars().nth(i))
    }).collect()
}

/// TSL 3.1: byte 0 = 0x80 + address (0-126); byte 1 = tallies 1-4 in bits 0-3, brightness in bits 4-5; then 16
/// ASCII characters, space padded. Tally 1 = on air, tally 2 = live, tally 3 = work light.
pub fn encode_v31(index: i64, umd: &Umd, brightness: u8) -> Vec<u8> {
    let mut b = vec![0x20u8; 18];
    b[0] = 0x80 + index.clamp(0, 126) as u8;
    b[1] = (umd.on_air as u8) | ((umd.live as u8) << 1) | ((umd.panic as u8) << 2) | ((brightness & 3) << 4);
    for (i, c) in ascii(&umd.text).bytes().take(16).enumerate() { b[2 + i] = c; }
    b
}

/// TSL 5.0: PBC (uint16 LE, bytes after it), VER 0, FLAGS (bit 0 = UTF-16LE text), SCREEN (uint16 LE), then one
/// display message: INDEX (uint16 LE), CONTROL (uint16 LE: right tally bits 0-1, text tally 2-3, left tally 4-5,
/// brightness 6-7), LENGTH (uint16 LE), TEXT.
pub fn encode_v5(index: i64, umd: &Umd, screen: i64, brightness: u8) -> Vec<u8> {
    let text: Vec<u8> = umd.text.encode_utf16().take(128).flat_map(|u| u.to_le_bytes()).collect();
    let mut body = vec![0u8, 1];
    body.extend((screen as u16).to_le_bytes());
    body.extend((index as u16).to_le_bytes());
    let ctl: u16 = (umd.right as u16 & 3) | ((umd.text_tally as u16 & 3) << 2) | ((umd.left as u16 & 3) << 4) | ((brightness as u16 & 3) << 6);
    body.extend(ctl.to_le_bytes());
    body.extend((text.len() as u16).to_le_bytes());
    body.extend(text);
    let mut pkt = (body.len() as u16).to_le_bytes().to_vec();
    pkt.extend(body);
    pkt
}
/// TSL 5.0 over TCP: DLE STX before each packet, and every DLE (0xFE) inside it doubled.
pub fn wrap_v5_tcp(pkt: &[u8]) -> Vec<u8> {
    let mut out = vec![0xfe, 0x02];
    for b in pkt { out.push(*b); if *b == 0xfe { out.push(0xfe); } }
    out
}
/// One target (a normalised TSL config: protocol, host, port, version, index, screen) and what it shows.
pub fn packet_for(cfg: &Value, umd: &Umd) -> Vec<u8> {
    let index = cfg["index"].as_i64().unwrap_or(0);
    if s(cfg, "version") == "5" {
        let p = encode_v5(index, umd, cfg["screen"].as_i64().unwrap_or(0), 3);
        if s(cfg, "protocol") == "tcp" { wrap_v5_tcp(&p) } else { p }
    } else { encode_v31(index, umd, 3) }
}

struct Conn { sock: Option<TcpStream>, at: f64, err: Option<String> }

/// Sends every configured space: targets are (space id, normalised config, what it shows).
#[derive(Default)]
pub struct TslOut { udp: Option<UdpSocket>, tcp: HashMap<String, Conn>, last: HashMap<String, (Vec<u8>, f64)>, pub status: Map<String, Value>, pub refresh_ms: f64 }

impl TslOut {
    pub fn new() -> TslOut { TslOut { refresh_ms: 2000.0, ..Default::default() } }
    fn tcp(&mut self, host: &str, port: u16) -> &mut Conn {
        let k = format!("{}:{}", host, port);
        let now = now_ms();
        let stale = self.tcp.get(&k).map(|c| c.sock.is_none() && now - c.at >= 5000.0).unwrap_or(true);
        if stale {
            // connect (wait 5 s between tries)
            let mut c = Conn { sock: None, at: now, err: None };
            match (host, port).to_socket_addrs().map_err(|e| e.to_string()).and_then(|mut a| a.next().ok_or_else(|| "host did not resolve".to_string()))
                .and_then(|a| TcpStream::connect_timeout(&a, Duration::from_millis(500)).map_err(|e| e.to_string())) {
                Ok(st) => { st.set_nodelay(true).ok(); st.set_write_timeout(Some(Duration::from_millis(300))).ok(); c.sock = Some(st); }
                Err(e) => c.err = Some(e),
            }
            self.tcp.insert(k.clone(), c);
        }
        self.tcp.get_mut(&k).unwrap()
    }
    pub fn send(&mut self, targets: &[(String, Value, Umd)], force: bool) {
        let now = now_ms();
        let mut seen = HashSet::new();
        for (space, c, umd) in targets {
            let key = format!("{}|{}|{}|{}|{}|{}", s(c, "protocol"), s(c, "host"), c["port"], s(c, "version"), c["screen"].as_i64().unwrap_or(0), c["index"]);
            seen.insert(key.clone());
            let pkt = packet_for(c, umd);
            if let Some((p, at)) = self.last.get(&key) { if *p == pkt && !force && now - at < self.refresh_ms { continue; } }
            let (host, port) = (s(c, "host").to_string(), c["port"].as_u64().unwrap_or(0) as u16);
            if s(c, "protocol") == "tcp" {
                let conn = self.tcp(&host, port);
                let res = match conn.sock.as_mut() { Some(st) => st.write_all(&pkt).map_err(|e| e.to_string()), None => Err(conn.err.clone().unwrap_or_else(|| "connecting".into())) };
                if let Err(e) = res {
                    if conn.sock.take().is_some() { conn.at = now; conn.err = Some(e.clone()); }
                    self.status.insert(key, json!({"ok": false, "error": e}));
                    continue;
                }
            } else {
                if self.udp.is_none() { match UdpSocket::bind("0.0.0.0:0") { Ok(u) => self.udp = Some(u), Err(e) => { self.status.insert(key, json!({"ok": false, "error": e.to_string()})); continue; } } }
                if let Err(e) = self.udp.as_ref().unwrap().send_to(&pkt, (host.as_str(), port)) { self.status.insert(key, json!({"ok": false, "error": e.to_string()})); continue; }
            }
            self.last.insert(key.clone(), (pkt, now));
            self.status.insert(key, json!({"ok": true, "at": num(now.floor()), "space": space, "text": umd.text}));
        }
        self.last.retain(|k, _| seen.contains(k));
        self.status.retain(|k, _| seen.contains(k));
    }
}

/// A space's TSL settings with the defaults filled in (normTsl in src/engine.js).
pub fn norm_tsl(c: &Value) -> Value {
    use crate::rigedit::{jn, js_str};
    let p = js_str(c.get("protocol")).to_lowercase();
    let protocol = if ["udp", "tcp", "off"].contains(&p.as_str()) { p } else { "udp".into() };
    let v = js_str(c.get("version"));
    let version = if v == "5" || v == "5.0" { "5" } else { "3.1" };
    let host = c.get("host").filter(|h| crate::util::truthy(h)).map(|h| js_str(Some(h)).trim().to_string()).unwrap_or_default();
    let port = { let x = jn(c.get("port")); if x.is_nan() || x == 0.0 { if version == "5" { 8900.0 } else { 4003.0 } } else { x } };
    let index = { let x = jn(c.get("index")); if x.is_finite() && x.fract() == 0.0 { x } else { 0.0 } };
    let screen = { let x = jn(c.get("screen")); if x.is_nan() { 0.0 } else { x } };
    let label = match c.get("label") { None | Some(Value::Null) => Value::Null, Some(l) => json!(js_str(Some(l)).chars().take(40).collect::<String>()) };
    json!({"protocol": protocol, "host": host, "port": num(port), "version": version, "index": num(index), "screen": num(screen), "label": label})
}
