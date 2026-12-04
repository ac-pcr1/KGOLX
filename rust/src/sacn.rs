//! sACN (ANSI E1.31) sender and receiver, the same packets and timing as src/sacn.js.
use serde_json::{json, Value};
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::collections::{BTreeMap, HashMap};
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::engine::OutUniverse;
use crate::util::now_ms;

pub const SACN_PORT: u16 = 5568;
const ACN_ID: [u8; 12] = [0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00];

pub fn multicast_address(universe: u16) -> Ipv4Addr { Ipv4Addr::new(239, 255, (universe >> 8) as u8, (universe & 0xff) as u8) }

pub fn build_packet(cid: &[u8; 16], source_name: &str, priority: u8, sequence: u8, universe: u16, data: &[u8], terminated: bool) -> Vec<u8> {
    let mut b = vec![0u8; 638];
    let put16 = |b: &mut Vec<u8>, at: usize, v: u16| b[at..at + 2].copy_from_slice(&v.to_be_bytes());
    put16(&mut b, 0, 0x0010);
    put16(&mut b, 2, 0x0000);
    b[4..16].copy_from_slice(&ACN_ID);
    put16(&mut b, 16, 0x7000 | (638 - 16));
    b[18..22].copy_from_slice(&4u32.to_be_bytes());
    b[22..38].copy_from_slice(cid);
    put16(&mut b, 38, 0x7000 | (638 - 38));
    b[40..44].copy_from_slice(&2u32.to_be_bytes());
    let name: Vec<u8> = source_name.chars().take(63).collect::<String>().into_bytes();
    let n = name.len().min(63);
    b[44..44 + n].copy_from_slice(&name[..n]);
    b[108] = priority.min(200);
    put16(&mut b, 109, 0);
    b[111] = sequence;
    b[112] = if terminated { 0x40 } else { 0x00 };
    put16(&mut b, 113, universe);
    put16(&mut b, 115, 0x7000 | (638 - 115));
    b[117] = 0x02;
    b[118] = 0xa1;
    put16(&mut b, 119, 0);
    put16(&mut b, 121, 1);
    put16(&mut b, 123, 513);
    b[125] = 0;
    let m = data.len().min(512);
    b[126..126 + m].copy_from_slice(&data[..m]);
    b
}

#[derive(Debug, Clone)]
pub struct Packet { pub cid: String, pub source_name: String, pub priority: u8, pub sequence: u8, pub preview: bool, pub terminated: bool, pub universe: u16, pub data: Vec<u8> }

pub fn parse_packet(b: &[u8]) -> Option<Packet> {
    if b.len() < 126 || b[4..16] != ACN_ID { return None; }
    let u32at = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    let u16at = |i: usize| u16::from_be_bytes([b[i], b[i + 1]]);
    if u32at(18) != 4 || u32at(40) != 2 { return None; }
    if b[117] != 0x02 || b[125] != 0x00 { return None; }
    let count = (u16at(123) as usize).saturating_sub(1).min(512);
    let name = &b[44..108];
    let end = name.iter().position(|c| *c == 0).unwrap_or(64);
    let options = b[112];
    Some(Packet {
        cid: b[22..38].iter().map(|x| format!("{:02x}", x)).collect(),
        source_name: String::from_utf8_lossy(&name[..end]).into_owned(),
        priority: b[108], sequence: b[111], preview: options & 0x80 != 0, terminated: options & 0x40 != 0,
        universe: u16at(113),
        data: b[126..(126 + count).min(b.len())].to_vec(),
    })
}

/// A random-enough CID: no rand crate, so hash the time, the process id and a stack address.
pub fn new_cid() -> [u8; 16] {
    let mut h = sha1_smol::Sha1::new();
    let x = 0u8;
    h.update(format!("{}:{}:{:p}", now_ms(), std::process::id(), &x).as_bytes());
    let d = h.digest().bytes();
    let mut cid = [0u8; 16];
    cid.copy_from_slice(&d[..16]);
    cid[6] = (cid[6] & 0x0f) | 0x40; // shaped like a v4 UUID
    cid[8] = (cid[8] & 0x3f) | 0x80;
    cid
}

pub struct SacnSender {
    pub cid: [u8; 16],
    pub source_name: String,
    sock: UdpSocket,
    unicast: Option<Ipv4Addr>,
    seq: HashMap<u16, u8>,
    last: HashMap<u16, (u8, [u8; 512])>,
    sent_at: HashMap<u16, f64>,
    pub packets: u64,
    pub errors: u64,
    pub last_error: Option<String>,
}

impl SacnSender {
    /// Sends every universe at least once a second, and as often as the main loop runs while levels change.
    pub fn new(source_name: &str, unicast: Option<Ipv4Addr>, iface: Option<Ipv4Addr>) -> std::io::Result<SacnSender> {
        let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
        s.set_reuse_address(true)?;
        s.bind(&SockAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)))?;
        s.set_multicast_ttl_v4(8)?;
        if let Some(i) = iface { s.set_multicast_if_v4(&i)?; }
        Ok(SacnSender { cid: new_cid(), source_name: source_name.into(), sock: s.into(), unicast, seq: HashMap::new(), last: HashMap::new(), sent_at: HashMap::new(), packets: 0, errors: 0, last_error: None })
    }
    fn dest(&self, u: u16) -> SocketAddrV4 { SocketAddrV4::new(self.unicast.unwrap_or_else(|| multicast_address(u)), SACN_PORT) }
    pub fn send(&mut self, outputs: &BTreeMap<u16, OutUniverse>, force: bool) {
        let now = now_ms();
        for (u, o) in outputs {
            let same = self.last.get(u).map(|(p, d)| *p == o.priority && d[..] == o.data[..]).unwrap_or(false);
            if !force && same && now - self.sent_at.get(u).copied().unwrap_or(0.0) < 1000.0 { continue; }
            self.last.insert(*u, (o.priority, o.data));
            self.sent_at.insert(*u, now);
            let seq = self.seq.get(u).map(|s| s.wrapping_add(1)).unwrap_or(0);
            self.seq.insert(*u, seq);
            let pkt = build_packet(&self.cid, &self.source_name, o.priority, seq, *u, &o.data, false);
            match self.sock.send_to(&pkt, self.dest(*u)) {
                Ok(_) => self.packets += 1,
                Err(e) => { self.errors += 1; self.last_error = Some(e.to_string()); }
            }
        }
    }
    /// Tell receivers we are leaving (stream terminated), so the other copy takes over at once.
    pub fn close(&mut self, universes: &[u16]) {
        for u in universes {
            let seq = self.seq.get(u).map(|s| s.wrapping_add(1)).unwrap_or(0);
            let pkt = build_packet(&self.cid, &self.source_name, 100, seq, *u, &[0u8; 512], true);
            for _ in 0..3 { let _ = self.sock.send_to(&pkt, self.dest(*u)); }
        }
    }
    pub fn stats(&self) -> Value { json!({"packets": self.packets, "errors": self.errors, "lastError": self.last_error}) }
}

struct Frame { cid: String, priority: u8, data: Vec<u8>, at: f64 }
struct Source { source_name: String, universes: std::collections::BTreeSet<u16>, at: f64, priority: u8 }
#[derive(Default)]
struct Seen { frames: HashMap<u16, Frame>, sources: HashMap<String, Source> }

/// Listens for other consoles (e.g. Eos) so a look can be captured, and for health monitoring.
pub struct SacnReceiver { state: Arc<Mutex<Seen>>, pub error: Arc<Mutex<Option<String>>> }

impl SacnReceiver {
    pub fn start(universes: &[u16], ignore_cid: [u8; 16]) -> SacnReceiver {
        let state = Arc::new(Mutex::new(Seen::default()));
        let error = Arc::new(Mutex::new(None));
        let ignore: String = ignore_cid.iter().map(|x| format!("{:02x}", x)).collect();
        let (st, err, us) = (state.clone(), error.clone(), universes.to_vec());
        std::thread::Builder::new().name("sacn-in".into()).spawn(move || {
            let sock = (|| -> std::io::Result<UdpSocket> {
                let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
                s.set_reuse_address(true)?;
                s.bind(&SockAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, SACN_PORT)))?;
                for u in &us { if let Err(e) = s.join_multicast_v4(&multicast_address(*u), &Ipv4Addr::UNSPECIFIED) { *err.lock().unwrap() = Some(e.to_string()); } }
                Ok(s.into())
            })();
            let sock = match sock { Ok(s) => s, Err(e) => { *err.lock().unwrap() = Some(e.to_string()); return; } };
            sock.set_read_timeout(Some(Duration::from_millis(500))).ok();
            let mut buf = [0u8; 1500];
            loop {
                let n = match sock.recv_from(&mut buf) { Ok((n, _)) => n, Err(_) => continue };
                let Some(p) = parse_packet(&buf[..n]) else { continue };
                if p.preview || p.cid == ignore { continue; }
                let now = now_ms();
                let mut s = st.lock().unwrap_or_else(|e| e.into_inner());
                let src = s.sources.entry(p.cid.clone()).or_insert_with(|| Source { source_name: p.source_name.clone(), universes: Default::default(), at: 0.0, priority: p.priority });
                src.at = now; src.priority = p.priority; src.universes.insert(p.universe);
                if p.terminated { s.frames.remove(&p.universe); continue; }
                // keep the highest-priority foreign source for each universe
                let take = match s.frames.get(&p.universe) { None => true, Some(c) => c.cid == p.cid || p.priority >= c.priority || now - c.at > 2500.0 };
                if take { s.frames.insert(p.universe, Frame { cid: p.cid, priority: p.priority, data: p.data, at: now }); }
            }
        }).ok();
        SacnReceiver { state, error }
    }
    pub fn snapshot(&self, universes: &[u16]) -> BTreeMap<u16, Vec<u8>> {
        let now = now_ms();
        let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        universes.iter().filter_map(|u| s.frames.get(u).filter(|f| now - f.at < 2500.0).map(|f| (*u, f.data.clone()))).collect()
    }
    pub fn seen(&self) -> Value {
        let now = now_ms();
        let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        Value::Array(s.sources.values().filter(|x| now - x.at < 5000.0)
            .map(|x| json!({"sourceName": x.source_name, "priority": x.priority, "universes": x.universes.iter().collect::<Vec<_>>()})).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn packet_round_trip() {
        let cid = new_cid();
        let mut data = [0u8; 512];
        data[0] = 255; data[511] = 7;
        let p = parse_packet(&build_packet(&cid, "WXYZ LX-A", 150, 9, 3, &data, false)).unwrap();
        assert_eq!((p.source_name.as_str(), p.priority, p.sequence, p.universe, p.terminated), ("WXYZ LX-A", 150, 9, 3, false));
        assert_eq!((p.data[0], p.data[511], p.data.len()), (255, 7, 512));
        assert_eq!(multicast_address(258), Ipv4Addr::new(239, 255, 1, 2));
        assert!(parse_packet(&build_packet(&cid, "x", 100, 0, 1, &data, true)).unwrap().terminated);
    }
}
