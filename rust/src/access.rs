//! The shared programmer PIN (same record as the Node build: PBKDF2-HMAC-SHA1 over the PIN, salt as its hex
//! text, 20-byte key in hex), and random session tokens. No crypto crates: SHA-1 comes from sha1_smol.
use std::io::Read;

fn sha1(parts: &[&[u8]]) -> [u8; 20] {
    let mut h = sha1_smol::Sha1::new();
    for p in parts { h.update(p); }
    h.digest().bytes()
}

fn hmac_sha1(key: &[u8], msg: &[&[u8]]) -> [u8; 20] {
    let mut k = [0u8; 64];
    if key.len() > 64 { k[..20].copy_from_slice(&sha1(&[key])); } else { k[..key.len()].copy_from_slice(key); }
    let ipad: Vec<u8> = k.iter().map(|b| b ^ 0x36).collect();
    let opad: Vec<u8> = k.iter().map(|b| b ^ 0x5c).collect();
    let mut parts: Vec<&[u8]> = vec![&ipad];
    parts.extend_from_slice(msg);
    let inner = sha1(&parts);
    sha1(&[&opad, &inner])
}

/// PBKDF2-HMAC-SHA1, one 20-byte block.
pub fn pin_hash(pin: &str, salt: &str, iter: u32) -> String {
    let mut u = hmac_sha1(pin.as_bytes(), &[salt.as_bytes(), &1u32.to_be_bytes()]);
    let mut t = u;
    for _ in 1..iter.max(1) {
        u = hmac_sha1(pin.as_bytes(), &[&u]);
        for i in 0..20 { t[i] ^= u[i]; }
    }
    hex(&t)
}

pub fn hex(b: &[u8]) -> String { b.iter().map(|x| format!("{:02x}", x)).collect() }

/// Random bytes as hex: the system's random source, or (if it can't be read) a hash of the time and a counter.
pub fn random_hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b)).is_ok() { return hex(&b); }
    static C: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let mut out = Vec::new();
    while out.len() < n {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let c = C.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        out.extend_from_slice(&sha1(&[&t.to_le_bytes(), &c.to_le_bytes(), &std::process::id().to_le_bytes()]));
    }
    hex(&out[..n])
}

pub const PIN_ITER: u32 = 100_000;

/// A new PIN record: {salt, hash, iter}.
pub fn pin_record(pin: &str) -> serde_json::Value {
    let salt = random_hex(16);
    serde_json::json!({"salt": salt, "hash": pin_hash(pin, &salt, PIN_ITER), "iter": PIN_ITER})
}

pub fn pin_shape(pin: &str) -> bool { (4..=12).contains(&pin.chars().count()) && !pin.chars().any(char::is_whitespace) }

/// Compare without stopping at the first difference.
pub fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) { diff |= (*a.get(i).unwrap_or(&0) ^ *b.get(i).unwrap_or(&1)) as usize; }
    diff == 0
}

pub fn pin_ok(record: Option<&serde_json::Value>, pin: &str) -> bool {
    let Some(r) = record else { return false };
    let (Some(salt), Some(hash), Some(iter)) = (r["salt"].as_str(), r["hash"].as_str(), r["iter"].as_u64()) else { return false };
    same(&pin_hash(pin, salt, iter.min(1_000_000) as u32), hash)
}

/// The record's shape, as the Node build checks it.
pub fn valid_record(r: &serde_json::Value) -> bool {
    let hexn = |v: &serde_json::Value, n: usize| v.as_str().map(|s| s.len() == n && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))).unwrap_or(false);
    hexn(&r["salt"], 32) && hexn(&r["hash"], 40) && r["iter"].as_u64().map(|i| (1000..=1_000_000).contains(&i)).unwrap_or(false)
}

#[cfg(test)]
mod t {
    #[test]
    fn pbkdf2_sha1_matches_rfc6070() {
        assert_eq!(super::pin_hash("password", "salt", 1), "0c60c80f961f0e71f3a9b524af6012062fe037a6");
        assert_eq!(super::pin_hash("password", "salt", 4096), "4b007901b765489abead49d926f721d065a429c1");
    }
}
