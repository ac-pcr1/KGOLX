//! The two-copy tests from test/peer.test.js: two copies linked in memory, on one fake clock.
mod common;
use common::*;
use studio_lx::engine::{Engine, Opts};
use studio_lx::peer::{Peer, Settings, Submit};
use serde_json::{json, Value};
use std::collections::BTreeMap;

type Out = BTreeMap<u16, (Vec<u8>, u8)>;
struct Copy { name: String, e: Engine, p: Peer, alive: bool, outputs: Vec<(f64, String, Out)> }
struct Rig { clock: FakeClock, copies: Vec<Copy>, cut: bool, config: Value }

fn snap_out(e: &Engine) -> Out { e.outputs().into_iter().map(|(u, o)| (u, (o.data.to_vec(), o.priority))).collect() }

impl Rig {
    fn new(config: Value) -> Rig { Rig { clock: FakeClock::new(1_000_000.0), copies: vec![], cut: false, config } }
    fn idx(&self, name: &str) -> usize { self.copies.iter().position(|c| c.name == name).unwrap() }
    fn start(&mut self, name: &str, persisted: Option<Value>, own: Option<Value>) -> usize {
        let cfgv = own.unwrap_or_else(|| self.config.clone());
        let mut e = Engine::new(&cfg(&cfgv), self.clock.clock(), None).unwrap();
        let p = Peer::new(name, &mut e, cfgv["triggers"].clone(), false, Settings::default(), persisted);
        let c = Copy { name: name.into(), e, p, alive: true, outputs: vec![] };
        if let Some(i) = self.copies.iter().position(|c| c.name == name) { self.copies[i] = c; i } else { self.copies.push(c); self.copies.len() - 1 }
    }
    fn kill(&mut self, name: &str) { let i = self.idx(name); self.copies[i].alive = false; }
    fn pair(&mut self, i: usize) -> (&mut Copy, Option<&mut Copy>) {
        let cut = self.cut;
        let (lo, hi) = self.copies.split_at_mut(1);
        let (me, other) = if i == 0 { (&mut lo[0], hi.first_mut()) } else { (&mut hi[i - 1], Some(&mut lo[0])) };
        let other = other.filter(|o| o.alive && !cut);
        (me, other)
    }
    fn poll(&mut self, i: usize) {
        let (me, other) = self.pair(i);
        let Some(body) = me.p.prepare_poll(&me.e) else { return };
        let res = match other { Some(o) => Ok(o.p.handle_sync(&mut o.e, &body)), None => Err("no answer".to_string()) };
        me.p.on_poll(&mut me.e, &body, res, 1.0);
        let (me, mut other) = self.pair(i);
        for (id, b) in me.p.take_forwards(&me.e) {
            let res = match other.as_mut() { Some(o) => o.p.handle_apply(&mut o.e, &b), None => Err("no answer".to_string()) };
            me.p.on_forward_result(&mut me.e, id, res);
        }
    }
    fn submit(&mut self, name: &str, cmd: Value) -> Value {
        let i = self.idx(name);
        let (me, other) = self.pair(i);
        match me.p.submit(&mut me.e, cmd.clone()) {
            Submit::Done(r) => r.unwrap_or_else(|e| json!({"ok": false, "message": e})),
            Submit::Proxy(body) => match other.map(|o| o.p.handle_apply(&mut o.e, &body)) {
                Some(Ok(r)) if r["notLeader"] != true => r,
                _ => me.p.queue(&me.e, cmd),
            },
        }
    }
    fn handover(&mut self, name: &str, by: &str) -> Value {
        let i = self.idx(name);
        let (me, other) = self.pair(i);
        let (term, body) = match me.p.prepare_handover(&me.e) { Ok(x) => x, Err(v) => return v };
        let res = match other { Some(o) => Ok(o.p.handle_promote(&mut o.e, &body)), None => Err("no answer".to_string()) };
        me.p.finish_handover(&mut me.e, term, res, by)
    }
    /// 50 ms ticks; each live copy ticks its engine and polls every 200 ms.
    fn run(&mut self, ms: f64) {
        for _ in 0..(ms / 50.0) as usize {
            self.clock.add(50.0);
            let t = self.clock.get();
            for i in 0..self.copies.len() {
                if !self.copies[i].alive { continue; }
                self.copies[i].e.tick();
                if t as u64 % 200 == 0 { self.poll(i); } else { let c = &mut self.copies[i]; c.p.evaluate(&mut c.e); }
                let c = &mut self.copies[i];
                let out = snap_out(&c.e);
                c.outputs.push((t, c.p.role.clone(), out));
            }
        }
    }
    fn saved(&self, name: &str) -> Value { let c = &self.copies[self.idx(name)]; json!({"term": c.p.term, "state": c.e.export_state(false)}) }
    fn c(&self, name: &str) -> &Copy { &self.copies[self.idx(name)] }
}

fn lvl(c: &Copy, u: u16, ch: usize) -> Option<u8> { c.e.outputs().get(&u).map(|o| o.data[ch - 1]) }
fn pri(c: &Copy, u: u16) -> Option<u8> { c.e.outputs().get(&u).map(|o| o.priority) }
fn look(c: &Copy, s: &str) -> Option<String> { c.e.space(s).unwrap().look.clone() }
fn chase(c: &Copy, s: &str) -> Option<String> { c.e.space(s).unwrap().chase.as_ref().map(|x| x.name.clone()) }
fn logs<'a>(c: &'a Copy, typ: &str) -> Vec<&'a Value> { c.e.logs.iter().filter(|x| x["type"] == typ).collect() }
fn kgo() -> Rig { Rig::new(fixture()) }
fn pair(r: &mut Rig) { r.start("A", None, None); r.start("B", None, None); r.run(600.0); }

#[test]
fn starting_together_a_leads_b_follows_at_140() {
    let mut r = kgo();
    pair(&mut r);
    assert_eq!(r.c("A").p.role, "leader");
    assert_eq!(r.c("B").p.role, "follower");
    r.submit("A", json!({"op": "fire", "space": "main", "look": "am", "fade": 0, "source": "panel"}));
    r.run(400.0);
    assert_eq!(pri(r.c("A"), 2), Some(150));
    assert_eq!(pri(r.c("B"), 2), Some(140));
    assert_eq!(lvl(r.c("B"), 2, 1), lvl(r.c("A"), 2, 1));
    assert_eq!(lvl(r.c("B"), 2, 1), Some(common::r(85.0 * 2.55)));
}

#[test]
fn leader_dies_follower_takes_over_mid_hit() {
    let mut r = kgo();
    pair(&mut r);
    r.submit("A", json!({"op": "fire", "space": "main", "look": "night", "fade": 0, "source": "rosstalk"}));
    r.submit("A", json!({"op": "chase", "space": "main", "chase": "series", "source": "rosstalk"}));
    r.run(1000.0);
    r.kill("A");
    let killed_at = r.clock.get();
    r.run(1400.0);
    assert_eq!(r.c("B").p.role, "follower", "not before the failover time");
    r.run(400.0);
    let b = r.c("B");
    assert_eq!(b.p.role, "leader");
    let took = logs(b, "takeover");
    assert_eq!(took.len(), 1);
    assert!(took[0]["reason"].as_str().unwrap().contains("not answering"));
    assert_eq!(b.p.term, 2);
    assert_eq!(pri(b, 3), Some(150));
    assert_eq!(chase(b, "main").as_deref(), Some("series"));
    assert_eq!(b.e.space("main").unwrap().chase.as_ref().unwrap().prev_look.as_deref(), Some("night"));
    // the follower never sent a different look from the leader while both were up
    let a = r.c("A");
    let lead: BTreeMap<u64, &Out> = a.outputs.iter().map(|(t, _, o)| (*t as u64, o)).collect();
    let both: Vec<_> = b.outputs.iter().filter(|(t, role, _)| *t < killed_at && role == "follower").collect();
    for (t, _, o) in both.iter().rev().take(10) {
        let Some(ao) = lead.get(&(*t as u64)) else { continue };
        for u in [2u16, 3] { for i in 0..512 { assert!((ao[&u].0[i] as i32 - o[&u].0[i] as i32).abs() <= 40, "u{} ch{} drift", u, i + 1); } }
    }
}

#[test]
fn old_leader_returns_with_stale_state_and_follows() {
    let mut r = kgo();
    pair(&mut r);
    r.submit("A", json!({"op": "fire", "space": "main", "look": "night", "fade": 0, "source": "panel"}));
    r.run(400.0);
    let stale = r.saved("A");
    r.kill("A");
    r.run(2000.0);
    assert_eq!(r.c("B").p.role, "leader");
    r.submit("B", json!({"op": "fire", "space": "main", "look": "am", "fade": 0, "source": "panel"}));
    r.run(200.0);
    r.start("A", Some(stale), None);
    r.run(1500.0);
    let a2 = r.c("A");
    assert_eq!(a2.p.role, "follower");
    assert_eq!(r.c("B").p.role, "leader", "no automatic grab back");
    assert_eq!(look(a2, "main").as_deref(), Some("am"));
    for (_, role, out) in &a2.outputs {
        if role == "syncing" { assert!(out.is_empty(), "silent while syncing"); }
        else { for (_, (_, p)) in out { assert_ne!(*p, 150, "never at leader priority"); } }
    }
    let night_key = common::r(80.0 * 2.55);
    assert!(!a2.outputs.iter().any(|(_, _, o)| o.get(&2).map(|x| x.0[0] == night_key).unwrap_or(false)), "the stale night look never went out");
    assert_eq!(lvl(a2, 2, 1), Some(common::r(85.0 * 2.55)));
}

#[test]
fn cue_during_takeover_runs_once_follower_leads() {
    let mut r = kgo();
    pair(&mut r);
    r.submit("A", json!({"op": "fire", "space": "main", "look": "am", "fade": 0, "source": "panel"}));
    r.run(400.0);
    r.kill("A");
    r.run(700.0);
    let res = r.submit("B", json!({"op": "rosstalk", "text": "macro on STUDIO_A-NIGHT", "source": "rosstalk", "by": "switcher", "broadcast": true}));
    assert_eq!(res["pending"], true);
    assert_eq!(look(r.c("B"), "main").as_deref(), Some("am"));
    r.run(1200.0);
    let b = r.c("B");
    assert_eq!(b.p.role, "leader");
    assert_eq!(look(b, "main").as_deref(), Some("night"));
    assert!(logs(b, "replay").iter().any(|x| x["input"].as_str().unwrap().contains("STUDIO_A-NIGHT")));
}

#[test]
fn cue_both_hear_runs_exactly_once() {
    let mut r = kgo();
    pair(&mut r);
    let cmd = json!({"op": "rosstalk", "text": "macro on STUDIO_A-HIT4", "source": "rosstalk", "by": "switcher", "broadcast": true});
    r.submit("A", cmd.clone());
    r.submit("B", cmd);
    r.run(400.0);
    assert_eq!(r.c("B").p.status(0.0)["pending"], 0);
    r.kill("A");
    r.run(2000.0);
    assert_eq!(r.c("B").p.role, "leader");
    let runs = logs(r.c("A"), "chase").len() + logs(r.c("B"), "chase").len();
    assert_eq!(runs, 1);
    assert!(logs(r.c("B"), "replay").is_empty());
}

#[test]
fn cue_only_follower_heard_is_forwarded_once() {
    let mut r = kgo();
    pair(&mut r);
    r.submit("B", json!({"op": "closure", "n": 2, "state": "close", "source": "closure", "by": "gpi box", "broadcast": true}));
    r.run(1400.0);
    assert_eq!(look(r.c("A"), "flashcam1").as_deref(), Some("on"));
    assert_eq!(look(r.c("B"), "flashcam1").as_deref(), Some("on"));
    assert_eq!(logs(r.c("A"), "fire").iter().filter(|x| x["space"] == "flashcam1").count(), 1);
}

#[test]
fn panel_commands_to_follower_run_on_leader() {
    let mut r = kgo();
    pair(&mut r);
    let res = r.submit("B", json!({"op": "chase", "space": "main", "chase": "bigwin", "source": "panel", "by": "director"}));
    assert_eq!(res["ok"], true);
    assert_eq!(chase(r.c("A"), "main").as_deref(), Some("bigwin"));
    r.run(400.0);
    assert_eq!(chase(r.c("B"), "main").as_deref(), Some("bigwin"));
    assert!(logs(r.c("A"), "chase").iter().any(|x| x["by"] == "director"));
}

#[test]
fn network_split_heals_higher_term_keeps_lead() {
    let mut r = kgo();
    pair(&mut r);
    r.cut = true;
    r.run(2000.0);
    assert_eq!(r.c("A").p.role, "leader");
    assert_eq!(r.c("B").p.role, "leader");
    r.submit("B", json!({"op": "fire", "space": "main", "look": "pm", "fade": 0, "source": "panel"}));
    r.cut = false;
    r.run(800.0);
    assert_eq!(r.c("B").p.role, "leader");
    assert_eq!(r.c("A").p.role, "follower");
    assert_eq!(look(r.c("A"), "main").as_deref(), Some("pm"));
    assert!(logs(r.c("A"), "role").iter().any(|x| x["reason"].as_str().unwrap().contains("keeps the lead")));
}

#[test]
fn planned_handover() {
    let mut r = kgo();
    pair(&mut r);
    r.submit("A", json!({"op": "fire", "space": "main", "look": "midday", "fade": 0, "source": "panel"}));
    r.run(400.0);
    let h = r.handover("A", "engineer");
    assert_eq!(h["ok"], true);
    assert_eq!(r.c("B").p.role, "leader");
    assert_eq!(r.c("A").p.role, "follower");
    r.run(600.0);
    assert_eq!(r.c("B").p.role, "leader");
    assert_eq!(look(r.c("B"), "main").as_deref(), Some("midday"));
    assert!(logs(r.c("B"), "takeover").iter().any(|x| x["reason"].as_str().unwrap().contains("handed over by A")));
}

#[test]
fn lone_start_leads_after_grace_with_saved_look() {
    let mut r = kgo();
    let mut e = Engine::new(&cfg(&r.config), Box::new(|| 0.0), None).unwrap();
    e.fire("main", "night", &Opts::new("api"), Some(0.0)).unwrap();
    let save = json!({"term": 4, "state": e.export_state(false)});
    r.start("B", Some(save), None);
    r.run(2500.0);
    assert_eq!(r.c("B").p.role, "syncing");
    assert!(r.c("B").e.outputs().is_empty());
    r.run(1000.0);
    let b = r.c("B");
    assert_eq!(b.p.role, "leader");
    assert_eq!(b.p.term, 5);
    assert_eq!(look(b, "main").as_deref(), Some("night"));
    assert_eq!(lvl(b, 2, 1), Some(common::r(80.0 * 2.55)));
}

// ---------- station profiles ----------
#[test]
fn kfsn_pair_fails_over_mid_hit() {
    let mut r = Rig::new(station("kfsn"));
    pair(&mut r);
    assert_eq!(r.c("A").p.role, "leader");
    assert_eq!(r.c("B").p.role, "follower");
    for text in ["macro on KFSN-NIGHT", "macro on KFSN-FLASHCAM-ON", "macro on KFSN-HIT1"] {
        r.submit("A", json!({"op": "rosstalk", "text": text, "source": "rosstalk", "by": "switcher"}));
    }
    r.run(600.0);
    assert_eq!(chase(r.c("B"), "main").as_deref(), Some("bigwin"));
    assert_eq!(pri(r.c("B"), 3), Some(140));
    r.kill("A");
    r.run(2000.0);
    let b = r.c("B");
    assert_eq!(b.p.role, "leader");
    assert_eq!(pri(b, 1), Some(150));
    assert_eq!(chase(b, "main").as_deref(), Some("bigwin"), "the hit carries on through the takeover");
    assert!(lvl(b, 3, 1).unwrap() > 0, "FlashCam stays on");
    r.run(19000.0);
    assert_eq!(chase(r.c("B"), "main"), None);
    assert_eq!(look(r.c("B"), "main").as_deref(), Some("night"));
}

#[test]
fn copy_for_another_station_is_not_a_peer() {
    let mut r = kgo();
    r.start("A", None, None);
    r.start("B", None, Some(station("kfsn")));
    r.run(4000.0);
    assert_eq!(r.c("A").p.role, "leader");
    assert_eq!(r.c("B").p.role, "leader", "each leads its own station alone");
    assert!(r.c("A").p.peer.error.as_deref().unwrap().contains("kfsn station file, not kgo"));
    assert!(!r.c("B").e.spaces.contains_key("greenscreen"));
}
