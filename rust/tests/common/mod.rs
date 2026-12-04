#![allow(dead_code)]
use studio_lx::config::{from_value, Config};
use studio_lx::engine::{Engine, Opts};
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub fn station(id: &str) -> Value {
    let p = format!("{}/../stations/{}/station.json", env!("CARGO_MANIFEST_DIR"), id);
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}
/// The engine and peer tests run on a fixed copy of the KGO file from before the Eos import, so the
/// numbers they check don't move when the real show is re-imported.
pub fn fixture() -> Value {
    let p = format!("{}/../test/fixtures/engine-station.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}
pub fn cfg(v: &Value) -> Config { from_value(v.clone()).unwrap() }

/// A fake clock shared by everything in one test.
#[derive(Clone)]
pub struct FakeClock(pub Arc<AtomicU64>);
impl FakeClock {
    pub fn new(t: f64) -> Self { FakeClock(Arc::new(AtomicU64::new(t.to_bits()))) }
    pub fn get(&self) -> f64 { f64::from_bits(self.0.load(Ordering::SeqCst)) }
    pub fn add(&self, ms: f64) { self.0.store((self.get() + ms).to_bits(), Ordering::SeqCst) }
    pub fn clock(&self) -> Box<dyn Fn() -> f64 + Send> { let c = self.clone(); Box::new(move || c.get()) }
}

pub struct T { pub e: Engine, pub clock: FakeClock, pub config: Value }
impl T {
    pub fn new(station_id: &str) -> T { T::with(station(station_id)) }
    pub fn with(config: Value) -> T {
        let clock = FakeClock::new(1_000_000.0);
        let e = Engine::new(&cfg(&config), clock.clock(), None).unwrap();
        T { e, clock, config }
    }
    pub fn adv(&mut self, ms: f64) { self.clock.add(ms); self.e.tick(); }
    pub fn ch(&self, u: u16, c: usize) -> u8 { self.e.outputs()[&u].data[c - 1] }
    pub fn triggers(&self) -> Value { self.config["triggers"].clone() }
    pub fn logged(&self, typ: &str) -> Vec<Value> { self.e.logs.iter().filter(|x| x["type"] == typ).cloned().collect() }
}
pub fn o(source: &str) -> Opts { Opts::new(source) }
pub fn r(x: f64) -> u8 { x.round() as u8 }
