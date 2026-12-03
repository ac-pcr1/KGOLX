//! Minimal WebSocket server side (RFC 6455): text frames, ping/pong, close. The live levels feed that
//! the 3D viewers and the director panel subscribe to, same messages as the Node build.
use serde_json::Value;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Mutex;
use std::time::Duration;

const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

pub fn accept_key(key: &str) -> String {
    let mut h = sha1_smol::Sha1::new();
    h.update(key.as_bytes());
    h.update(GUID.as_bytes());
    crate::util::b64_encode(&h.digest().bytes())
}

pub fn frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let len = payload.len();
    let mut out = Vec::with_capacity(len + 10);
    out.push(0x80 | opcode);
    if len < 126 { out.push(len as u8); }
    else if len < 65536 { out.push(126); out.extend_from_slice(&(len as u16).to_be_bytes()); }
    else { out.push(127); out.extend_from_slice(&(len as u64).to_be_bytes()); }
    out.extend_from_slice(payload);
    out
}

#[derive(Clone, Debug)]
pub struct Opts { pub universes: bool, pub events: bool, pub patch: bool }

pub struct Client { pub id: u64, stream: TcpStream, pub opts: Opts, pub name: Option<String>, pub addr: String, pub since: f64 }

#[derive(Default)]
pub struct Hub { clients: Mutex<Vec<Client>>, next: Mutex<u64> }

impl Hub {
    pub fn new() -> Hub { Hub::default() }
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Client>> { self.clients.lock().unwrap_or_else(|e| e.into_inner()) }

    /// Registers an upgraded connection; the returned id is used by the reader loop.
    pub fn add(&self, stream: &TcpStream, addr: String) -> std::io::Result<u64> {
        let w = stream.try_clone()?;
        // a slow client gets dropped rather than holding up the feed for everyone
        w.set_write_timeout(Some(Duration::from_millis(1500))).ok();
        let id = { let mut n = self.next.lock().unwrap_or_else(|e| e.into_inner()); *n += 1; *n };
        self.lock().push(Client { id, stream: w, opts: Opts { universes: false, events: true, patch: false }, name: None, addr, since: crate::util::now_ms() });
        Ok(id)
    }
    pub fn remove(&self, id: u64) {
        let mut c = self.lock();
        if let Some(i) = c.iter().position(|x| x.id == id) { let x = c.remove(i); let _ = x.stream.shutdown(std::net::Shutdown::Both); }
    }
    pub fn len(&self) -> usize { self.lock().len() }
    pub fn is_empty(&self) -> bool { self.len() == 0 }
    pub fn any_universes(&self) -> bool { self.lock().iter().any(|c| c.opts.universes) }
    pub fn opts(&self, id: u64) -> Option<Opts> { self.lock().iter().find(|c| c.id == id).map(|c| c.opts.clone()) }
    pub fn set_opts(&self, id: u64, f: impl FnOnce(&mut Opts)) { if let Some(c) = self.lock().iter_mut().find(|c| c.id == id) { f(&mut c.opts); } }
    pub fn set_name(&self, id: u64, name: String) { if let Some(c) = self.lock().iter_mut().find(|c| c.id == id) { c.name = Some(name); } }
    pub fn list(&self) -> Vec<Value> {
        self.lock().iter().map(|c| serde_json::json!({"name": c.name, "addr": c.addr, "since": crate::util::num(c.since.floor())})).collect()
    }

    fn write_to(&self, pick: impl Fn(&Client) -> Option<std::sync::Arc<Vec<u8>>>) {
        let mut dead = vec![];
        {
            let mut c = self.lock();
            for cl in c.iter_mut() {
                if let Some(buf) = pick(cl) {
                    if cl.stream.write_all(&buf).is_err() { dead.push(cl.id); }
                }
            }
        }
        for id in dead { self.remove(id); }
    }
    pub fn send(&self, id: u64, msg: &Value) {
        let buf = std::sync::Arc::new(frame(0x1, msg.to_string().as_bytes()));
        self.write_to(|c| if c.id == id { Some(buf.clone()) } else { None });
    }
    pub fn broadcast(&self, msg: &Value, filter: impl Fn(&Opts) -> bool) {
        if self.is_empty() { return; }
        let buf = std::sync::Arc::new(frame(0x1, msg.to_string().as_bytes()));
        self.write_to(|c| if filter(&c.opts) { Some(buf.clone()) } else { None });
    }
    /// Levels go out in two flavours: plain, and with raw universes for clients that asked.
    pub fn send_split(&self, plain: &Value, with_universes: Option<&Value>) {
        let p = std::sync::Arc::new(frame(0x1, plain.to_string().as_bytes()));
        let u = with_universes.map(|w| std::sync::Arc::new(frame(0x1, w.to_string().as_bytes())));
        self.write_to(|c| if c.opts.universes { u.clone().or_else(|| Some(p.clone())) } else { Some(p.clone()) });
    }
    pub fn close_all(&self) {
        let mut c = self.lock();
        for cl in c.iter_mut() { let _ = cl.stream.write_all(&frame(0x8, &[])); let _ = cl.stream.shutdown(std::net::Shutdown::Both); }
        c.clear();
    }
}

/// Reads frames until the client goes away. Text messages that parse as JSON go to on_message.
pub fn read_loop(mut s: TcpStream, hub: &Hub, id: u64, mut on_message: impl FnMut(Value)) {
    let mut buf: Vec<u8> = vec![];
    let mut tmp = [0u8; 8192];
    s.set_read_timeout(None).ok();
    loop {
        let n = match s.read(&mut tmp) { Ok(0) | Err(_) => break, Ok(n) => n };
        buf.extend_from_slice(&tmp[..n]);
        loop {
            if buf.len() < 2 { break; }
            let opcode = buf[0] & 0x0f;
            let masked = buf[1] & 0x80 != 0;
            let mut len = (buf[1] & 0x7f) as usize;
            let mut off = 2;
            if len == 126 { if buf.len() < 4 { break; } len = u16::from_be_bytes([buf[2], buf[3]]) as usize; off = 4; }
            else if len == 127 { if buf.len() < 10 { break; } len = u64::from_be_bytes(buf[2..10].try_into().unwrap()) as usize; off = 10; }
            if len > 1 << 20 { hub.remove(id); return; } // 1 MB cap on incoming messages
            let need = off + if masked { 4 } else { 0 } + len;
            if buf.len() < need { break; }
            let mut payload = buf[off + if masked { 4 } else { 0 }..need].to_vec();
            if masked { let m = [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]; for (i, b) in payload.iter_mut().enumerate() { *b ^= m[i & 3]; } }
            buf.drain(..need);
            match opcode {
                0x8 => { let _ = s.write_all(&frame(0x8, &[])); hub.remove(id); return; }
                0x9 => { let _ = s.write_all(&frame(0xA, &payload)); }
                0x1 => { if let Ok(v) = serde_json::from_slice::<Value>(&payload) { on_message(v); } }
                _ => {}
            }
        }
    }
    hub.remove(id);
}
