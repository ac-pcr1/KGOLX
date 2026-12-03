//! A small HTTP/1.1 server side (request parsing, responses) and a client for the copy-to-copy POSTs.
//! Plain std networking, no dependencies: the controller's API is a handful of JSON routes on a studio LAN.
use serde_json::Value;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// the caller's address, for counting wrong programmer PINs
    pub peer: String,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
    pub fn q(&self, name: &str) -> Option<&str> { self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str()) }
    pub fn has(&self, name: &str) -> bool { self.query.iter().any(|(k, _)| k == name) }
    pub fn keep_alive(&self) -> bool { !self.header("connection").map(|c| c.eq_ignore_ascii_case("close")).unwrap_or(false) }
    /// The JSON body, or {} when empty.
    pub fn json(&self) -> Result<Value, String> {
        if self.body.iter().all(|b| b.is_ascii_whitespace()) { return Ok(Value::Object(Default::default())); }
        serde_json::from_slice(&self.body).map_err(|e| format!("Bad JSON body: {}", e))
    }
}

pub fn url_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => { out.push(b' '); i += 1; }
            b'%' if i + 2 < b.len() => {
                match u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16) {
                    Ok(v) => { out.push(v); i += 3; }
                    Err(_) => { out.push(b'%'); i += 1; }
                }
            }
            c => { out.push(c); i += 1; }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query(q: &str) -> Vec<(String, String)> {
    q.split('&').filter(|p| !p.is_empty()).map(|p| {
        let (k, v) = p.split_once('=').unwrap_or((p, ""));
        (url_decode(k), url_decode(v))
    }).collect()
}

/// Reads one request. Ok(None) means the client closed the connection.
pub fn read_request(r: &mut BufReader<TcpStream>) -> std::io::Result<Option<Request>> {
    let mut line = String::new();
    loop {
        line.clear();
        if r.read_line(&mut line)? == 0 { return Ok(None); }
        if !line.trim().is_empty() { break; }
    }
    if line.len() > 8192 { return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "request line too long")); }
    let mut parts = line.trim_end().splitn(3, ' ');
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let mut headers = vec![];
    let mut total = 0usize;
    loop {
        let mut h = String::new();
        if r.read_line(&mut h)? == 0 { return Ok(None); }
        total += h.len();
        if total > 65536 { return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "headers too large")); }
        let h = h.trim_end();
        if h.is_empty() { break; }
        if let Some((k, v)) = h.split_once(':') { headers.push((k.trim().to_string(), v.trim().to_string())); }
    }
    let (path, query) = match target.split_once('?') { Some((p, q)) => (p.to_string(), parse_query(q)), None => (target.clone(), vec![]) };
    let mut req = Request { method, path: url_decode(&path), query, headers, body: vec![], peer: String::new() };
    if let Some(n) = req.header("content-length").and_then(|v| v.parse::<usize>().ok()) {
        if n > 1_000_000 { return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Body too large")); }
        let mut body = vec![0u8; n];
        r.read_exact(&mut body)?;
        req.body = body;
    } else if req.header("transfer-encoding").map(|t| t.eq_ignore_ascii_case("chunked")).unwrap_or(false) {
        req.body = read_chunked(r, 1_000_000)?;
    }
    Ok(Some(req))
}

fn read_chunked<R: BufRead>(r: &mut R, cap: usize) -> std::io::Result<Vec<u8>> {
    let mut out = vec![];
    loop {
        let mut size = String::new();
        if r.read_line(&mut size)? == 0 { break; }
        let n = usize::from_str_radix(size.trim().split(';').next().unwrap_or("0"), 16).unwrap_or(0);
        if n == 0 {
            // trailers until a blank line
            loop { let mut t = String::new(); if r.read_line(&mut t)? == 0 || t.trim().is_empty() { break; } }
            break;
        }
        if out.len() + n > cap { return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Body too large")); }
        let start = out.len();
        out.resize(start + n, 0);
        r.read_exact(&mut out[start..])?;
        let mut crlf = String::new();
        r.read_line(&mut crlf)?;
    }
    Ok(out)
}

pub fn reason(code: u16) -> &'static str {
    match code {
        101 => "Switching Protocols", 200 => "OK", 204 => "No Content", 400 => "Bad Request", 401 => "Unauthorized",
        403 => "Forbidden", 404 => "Not Found", 409 => "Conflict", 500 => "Internal Server Error", _ => "OK",
    }
}

pub fn write_response(w: &mut TcpStream, code: u16, content_type: &str, body: &[u8], keep_alive: bool, extra: &[(&str, &str)]) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\ncontent-type: {}\r\ncache-control: no-store\r\naccess-control-allow-origin: *\r\ncontent-length: {}\r\nconnection: {}\r\n",
        code, reason(code), content_type, body.len(), if keep_alive { "keep-alive" } else { "close" });
    for (k, v) in extra { head.push_str(&format!("{}: {}\r\n", k, v)); }
    head.push_str("\r\n");
    w.write_all(head.as_bytes())?;
    w.write_all(body)?;
    w.flush()
}

/// POST JSON to the other copy. Answers 2xx and 409 (a refusal, still a JSON answer) count as answers.
pub fn post_json(base: &str, path: &str, body: &Value, timeout_ms: u64, token: Option<&str>) -> Result<Value, String> {
    request_json("POST", base, path, Some(body), timeout_ms, token)
}
/// GET JSON from the other copy (the status page reads the leader's trigger log this way).
pub fn get_json(base: &str, path: &str, timeout_ms: u64, token: Option<&str>) -> Result<Value, String> {
    request_json("GET", base, path, None, timeout_ms, token)
}
fn request_json(method: &str, base: &str, path: &str, body: Option<&Value>, timeout_ms: u64, token: Option<&str>) -> Result<Value, String> {
    let rest = base.strip_prefix("http://").ok_or_else(|| format!("Only http:// peers are supported: {}", base))?;
    let (hostport, prefix) = match rest.find('/') { Some(i) => (&rest[..i], &rest[i..]), None => (rest, "") };
    let hostport = if hostport.contains(':') { hostport.to_string() } else { format!("{}:80", hostport) };
    let timeout = Duration::from_millis(timeout_ms.max(1));
    let addr = hostport.to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("peer address did not resolve")?;
    let mut s = TcpStream::connect_timeout(&addr, timeout).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(timeout)).ok();
    s.set_write_timeout(Some(timeout)).ok();
    s.set_nodelay(true).ok();
    let payload = match body { Some(b) => serde_json::to_vec(b).map_err(|e| e.to_string())?, None => vec![] };
    let auth = token.map(|t| format!("authorization: Bearer {}\r\n", t)).unwrap_or_default();
    let ctype = if body.is_some() { "content-type: application/json\r\n" } else { "" };
    let head = format!("{} {}{} HTTP/1.1\r\nhost: {}\r\n{}content-length: {}\r\n{}connection: close\r\n\r\n",
        method, prefix, path, hostport, ctype, payload.len(), auth);
    s.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    s.write_all(&payload).map_err(|e| e.to_string())?;
    let mut r = BufReader::new(s);
    let mut status = String::new();
    r.read_line(&mut status).map_err(|e| e.to_string())?;
    let code: u16 = status.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or("bad answer from peer")?;
    let mut len: Option<usize> = None;
    let mut chunked = false;
    loop {
        let mut h = String::new();
        if r.read_line(&mut h).map_err(|e| e.to_string())? == 0 { break; }
        let h = h.trim_end();
        if h.is_empty() { break; }
        if let Some((k, v)) = h.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") { len = v.trim().parse().ok(); }
            if k.trim().eq_ignore_ascii_case("transfer-encoding") && v.trim().eq_ignore_ascii_case("chunked") { chunked = true; }
        }
    }
    let data = if chunked { read_chunked(&mut r, 32 << 20).map_err(|e| e.to_string())? }
        else if let Some(n) = len { let mut b = vec![0; n]; r.read_exact(&mut b).map_err(|e| e.to_string())?; b }
        else { let mut b = vec![]; r.read_to_end(&mut b).map_err(|e| e.to_string())?; b };
    if !(200..300).contains(&code) && code != 409 { return Err(format!("peer answered {}", code)); }
    serde_json::from_slice(&data).map_err(|e| format!("peer answer: {}", e))
}
