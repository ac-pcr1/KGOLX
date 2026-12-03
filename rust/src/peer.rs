//! Redundancy: two copies back each other up. The same protocol and rules as src/peer.js, so a Rust copy and a
//! Node copy can even pair with each other.
//!
//! The network calls happen outside this struct (and outside the lock the server holds): each exchange is split
//! into a "prepare" step that returns the request body and a step that takes the answer. Tests drive two copies
//! in memory with a fake clock the same way the Node tests do.
use crate::commands::{exec, input_key};
use crate::engine::{Engine, R};
use serde_json::{json, Map, Value};
use std::collections::VecDeque;

#[derive(Debug, Clone)]
pub struct Settings { pub poll_ms: f64, pub failover_ms: f64, pub startup_grace_ms: f64, pub forward_after_ms: f64, pub replay_max_age_ms: f64, pub dedupe_ms: f64, pub match_window_ms: f64, pub recent_keep_ms: f64 }
impl Default for Settings {
    fn default() -> Self { Settings { poll_ms: 200.0, failover_ms: 1500.0, startup_grace_ms: 3000.0, forward_after_ms: 800.0, replay_max_age_ms: 3000.0, dedupe_ms: 2000.0, match_window_ms: 1500.0, recent_keep_ms: 5000.0 } }
}
impl Settings {
    pub fn from(r: &crate::config::Redundancy) -> Settings {
        let d = Settings::default();
        Settings {
            poll_ms: r.poll_ms.unwrap_or(d.poll_ms), failover_ms: r.failover_ms.unwrap_or(d.failover_ms),
            startup_grace_ms: r.startup_grace_ms.unwrap_or(d.startup_grace_ms), forward_after_ms: r.forward_after_ms.unwrap_or(d.forward_after_ms),
            replay_max_age_ms: r.replay_max_age_ms.unwrap_or(d.replay_max_age_ms), dedupe_ms: r.dedupe_ms.unwrap_or(d.dedupe_ms),
            match_window_ms: r.match_window_ms.unwrap_or(d.match_window_ms), recent_keep_ms: r.recent_keep_ms.unwrap_or(d.recent_keep_ms),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct PeerInfo { pub node: Option<String>, pub rank: Option<i64>, pub role: Option<String>, pub term: Option<i64>, pub ok: bool, pub last_ok: Option<f64>, pub last_seen: Option<f64>, pub rtt_ms: Option<f64>, pub error: Option<String> }

struct Recent { seq: u64, key: String, at: f64, claimed: bool }
struct Pending { id: u64, key: Option<String>, cmd: Value, at: f64, forwarding: bool }

/// What submit decided: run here, or send to the leader (then call `queue` if that fails).
pub enum Submit { Done(R), Proxy(Value) }

pub struct Peer {
    pub node: String,
    pub rank: i64,
    pub station: String,
    pub s: Settings,
    pub standalone: bool,
    pub role: String,
    pub term: i64,
    pub takeovers: u32,
    pub peer: PeerInfo,
    triggers: Value,
    persisted: Option<Value>,
    started_at: f64,
    last_peer_ok: Option<f64>,
    recent: VecDeque<Recent>,
    seq: u64,
    pending: Vec<Pending>,
    pid: u64,
    matched: Vec<u64>,
    to_report: Vec<u64>,
    pub polling: bool,
    /// role changes since the owner last looked (so the server can mark the panel state dirty)
    pub role_changed: bool,
}

impl Peer {
    pub fn new(node: &str, engine: &mut Engine, triggers: Value, standalone: bool, settings: Settings, persisted: Option<Value>) -> Peer {
        let node = node.to_uppercase();
        let rank = node.chars().next().map(|c| c as i64 - 64).unwrap_or(1);
        let term = persisted.as_ref().and_then(|p| p.get("term")).and_then(|t| t.as_i64()).unwrap_or(0);
        let mut p = Peer {
            node, rank, station: engine.station.0.clone(), s: settings, standalone, role: String::new(), term, takeovers: 0,
            peer: PeerInfo::default(), triggers, persisted, started_at: engine.now(), last_peer_ok: None,
            recent: VecDeque::new(), seq: 0, pending: vec![], pid: 0, matched: vec![], to_report: vec![], polling: false, role_changed: false,
        };
        if standalone { p.set_role(engine, "leader", "single copy, no peer configured", false); }
        else { p.set_role(engine, "syncing", "starting", false); }
        p
    }

    fn log(&self, engine: &mut Engine, typ: &str, data: Value) {
        let mut m = Map::new();
        m.insert("node".into(), json!(self.node));
        m.insert("term".into(), json!(self.term));
        if let Value::Object(d) = data { for (k, v) in d { m.insert(k, v); } }
        engine.log(typ, Value::Object(m));
    }

    fn set_role(&mut self, engine: &mut Engine, role: &str, reason: &str, log: bool) {
        let prev = std::mem::replace(&mut self.role, role.to_string());
        engine.output_role = role.to_string();
        engine.passive = role != "leader";
        if log && prev != role {
            self.log(engine, if role == "leader" { "takeover" } else { "role" }, json!({"from": if prev.is_empty() { Value::Null } else { json!(prev) }, "to": role, "reason": reason}));
        }
        if role == "leader" && !prev.is_empty() && prev != "leader" { self.takeovers += 1; }
        self.role_changed = true;
        engine.changed = true;
    }

    // ---------- commands ----------
    pub fn submit(&mut self, engine: &mut Engine, cmd: Value) -> Submit {
        if self.role == "leader" { return Submit::Done(self.exec_local(engine, &cmd)); }
        if cmd.get("broadcast").and_then(|b| b.as_bool()).unwrap_or(false) {
            // the leader got this too; hold it until we see the leader ran it
            self.pid += 1;
            self.pending.push(Pending { id: self.pid, key: Some(input_key(&cmd)), cmd, at: engine.now(), forwarding: false });
            return Submit::Done(Ok(json!({"ok": true, "pending": true})));
        }
        Submit::Proxy(json!({"station": self.station, "from": self.node, "cmd": cmd}))
    }
    /// The leader could not be reached for a proxied command: keep it for a takeover.
    pub fn queue(&mut self, engine: &Engine, cmd: Value) -> Value {
        self.pid += 1;
        self.pending.push(Pending { id: self.pid, key: None, cmd, at: engine.now(), forwarding: false });
        json!({"ok": true, "queued": true, "message": format!("The leading copy is not answering. Copy {} will run this if it takes over.", self.node)})
    }

    fn exec_local(&mut self, engine: &mut Engine, cmd: &Value) -> R {
        let r = exec(engine, &self.triggers, cmd);
        if cmd.get("broadcast").and_then(|b| b.as_bool()).unwrap_or(false) {
            let now = engine.now();
            self.seq += 1;
            self.recent.push_back(Recent { seq: self.seq, key: input_key(cmd), at: now, claimed: false });
            self.prune_recent(now);
        }
        r
    }
    fn prune_recent(&mut self, now: f64) {
        while self.recent.front().map(|r| now - r.at > self.s.recent_keep_ms).unwrap_or(false) { self.recent.pop_front(); }
    }

    // ---------- the poll ----------
    /// The body to POST to the peer's /api/peer/sync, or None (standalone, or a poll already in flight).
    pub fn prepare_poll(&mut self, engine: &Engine) -> Option<Value> {
        if self.standalone || self.polling { return None; }
        self.polling = true;
        let report: Vec<u64> = self.to_report.drain(..).collect();
        Some(json!({"station": self.station, "node": self.node, "rank": self.rank, "term": self.term, "role": self.role, "looksTag": engine.looks_tag, "matched": report}))
    }
    /// The peer's answer (or the error) for a body from prepare_poll.
    pub fn on_poll(&mut self, engine: &mut Engine, body: &Value, result: Result<Value, String>, rtt_ms: f64) {
        self.polling = false;
        match result {
            Ok(resp) => self.on_answer(engine, &resp, rtt_ms),
            Err(e) => {
                self.peer.ok = false;
                self.peer.error = Some(e);
                if let Some(m) = body.get("matched").and_then(|m| m.as_array()) {
                    let mut back: Vec<u64> = m.iter().filter_map(|x| x.as_u64()).collect();
                    back.extend(self.to_report.drain(..));
                    self.to_report = back;
                }
            }
        }
        self.evaluate(engine);
    }

    fn on_answer(&mut self, engine: &mut Engine, resp: &Value, rtt: f64) {
        let now = engine.now();
        if let Some(st) = resp.get("station").and_then(|v| v.as_str()) {
            if st != self.station {
                // A copy for another station answered (wrong --peer address). Treat it as no peer at all.
                self.peer.ok = false;
                self.peer.error = Some(format!("The other copy runs the {} station file, not {}. Check --peer.", st, self.station));
                return;
            }
        }
        let role = resp.get("role").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let rank = resp.get("rank").and_then(|v| v.as_i64());
        let node = resp.get("node").and_then(|v| v.as_str()).map(String::from);
        let term = resp.get("term").and_then(|v| v.as_i64());
        self.peer = PeerInfo { node: node.clone(), rank, role: Some(role.clone()), term, ok: true, last_ok: Some(now), last_seen: self.peer.last_seen, rtt_ms: Some(rtt), error: None };
        self.last_peer_ok = Some(now);
        if rank == Some(self.rank) { self.peer.error = Some(format!("Both copies are set as node {}; give them different --node letters.", self.node)); }
        let pn = node.unwrap_or_default();
        let peer_rank = rank.unwrap_or(i64::MAX);
        match self.role.as_str() {
            "leader" => { if role == "leader" { self.resolve_two_leaders(engine, term.unwrap_or(0), peer_rank, &pn); } }
            "syncing" => {
                if role == "leader" { self.follow(engine, resp); self.set_role(engine, "follower", &format!("copied state from leader {}", pn), true); }
                else if role == "syncing" && self.rank < peer_rank { self.lead(engine, &format!("both copies starting; {} leads", self.node), true); }
            }
            "follower" => {
                if role == "leader" {
                    self.follow(engine, resp);
                    let recent = resp.get("recent").and_then(|r| r.as_array()).cloned().unwrap_or_default();
                    self.reconcile(&recent, now);
                } else if role == "syncing" { self.lead(engine, &format!("leader {} restarted and is syncing", pn), false); }
                else if role == "follower" && self.rank < peer_rank { self.lead(engine, "both copies following", false); }
            }
            _ => {}
        }
    }

    /// Time-based decisions; call every 100 ms or so.
    pub fn evaluate(&mut self, engine: &mut Engine) {
        if self.standalone { return; }
        let now = engine.now();
        let quiet = self.last_peer_ok.map(|t| now - t >= self.s.failover_ms).unwrap_or(true);
        if self.role == "syncing" {
            if now - self.started_at >= self.s.startup_grace_ms && quiet { self.lead(engine, "peer not answering at startup", true); }
        } else if self.role == "follower" && quiet {
            let ago = self.last_peer_ok.map(|t| format!("{}", crate::util::num(now - t))).unwrap_or_else(|| "?".into());
            let who = self.peer.node.clone().unwrap_or_default();
            let reason = format!("leader {} not answering for {} ms", who, ago).replace("  ", " ");
            self.lead(engine, &reason, false);
        }
    }

    fn follow(&mut self, engine: &mut Engine, resp: &Value) {
        if let Some(t) = resp.get("term").and_then(|t| t.as_i64()) { if t > self.term { self.term = t; } }
        if let Some(snap) = resp.get("snapshot").filter(|s| s.is_object()) {
            engine.import_state(snap, true);
            if snap.get("looks").is_some() { engine.looks_dirty = true; }
        }
    }

    fn lead(&mut self, engine: &mut Engine, reason: &str, restore: bool) {
        self.term = self.term.max(self.peer.term.unwrap_or(0)) + 1;
        let mut reason = reason.to_string();
        if restore {
            if let Some(st) = self.persisted.as_ref().and_then(|p| p.get("state")).cloned() {
                engine.import_state(&st, false);
                reason.push_str(", restored its last saved look");
            }
        }
        self.set_role(engine, "leader", &reason, true);
        self.replay_pending(engine);
    }

    fn replay_pending(&mut self, engine: &mut Engine) {
        let now = engine.now();
        let list: Vec<Pending> = self.pending.drain(..).collect();
        for p in list {
            let age = now - p.at;
            let what = p.key.clone().unwrap_or_else(|| p.cmd.get("op").and_then(|o| o.as_str()).unwrap_or("?").to_string());
            if age > self.s.replay_max_age_ms {
                self.log(engine, "dropped", json!({"input": what, "ageMs": crate::util::num(age), "reason": "too old to run after takeover"}));
                continue;
            }
            match self.exec_local(engine, &p.cmd) {
                Ok(_) => self.log(engine, "replay", json!({"input": what, "ageMs": crate::util::num(age)})),
                Err(e) => self.log(engine, "error", json!({"source": "replay", "message": e})),
            }
        }
    }

    fn resolve_two_leaders(&mut self, engine: &mut Engine, other_term: i64, other_rank: i64, other_node: &str) {
        let i_win = self.term > other_term || (self.term == other_term && self.rank < other_rank);
        if !i_win {
            self.set_role(engine, "syncing", &format!("{} is also leading (term {} vs {}); {} keeps the lead", other_node, other_term, self.term, other_node), true);
        }
    }

    // follower: match our pending inputs against what the leader ran
    fn reconcile(&mut self, recent: &[Value], now: f64) {
        for r in recent {
            let seq = r.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
            if self.matched.contains(&seq) { continue; }
            let key = r.get("key").and_then(|v| v.as_str()).unwrap_or("");
            let at = now - r.get("ageMs").map(crate::util::to_num).unwrap_or(0.0);
            let w = self.s.match_window_ms;
            if let Some(i) = self.pending.iter().position(|p| p.key.as_deref() == Some(key) && at >= p.at - w && at <= p.at + w) {
                self.pending.remove(i);
                self.matched.push(seq);
                self.to_report.push(seq);
            }
        }
        if self.matched.len() > 500 { let cut = self.matched.len() - 200; self.matched.drain(..cut); }
    }

    /// Follower: inputs to send to the leader now, as (id, body for /api/peer/apply). Report each result with
    /// on_forward_result.
    pub fn take_forwards(&mut self, engine: &Engine) -> Vec<(u64, Value)> {
        if self.role != "follower" || !self.peer.ok || self.peer.role.as_deref() != Some("leader") { return vec![]; }
        let now = engine.now();
        let mut out = vec![];
        for p in self.pending.iter_mut() {
            if p.forwarding { continue; }
            if p.key.is_some() && now - p.at < self.s.forward_after_ms { continue; }
            p.forwarding = true;
            out.push((p.id, json!({"station": self.station, "from": self.node, "cmd": p.cmd, "dedupeKey": p.key, "ageMs": crate::util::num(now - p.at)})));
        }
        out
    }
    pub fn on_forward_result(&mut self, engine: &mut Engine, id: u64, result: Result<Value, String>) {
        let Some(i) = self.pending.iter().position(|p| p.id == id) else { return };
        match result {
            Ok(r) if !r.get("notLeader").and_then(|v| v.as_bool()).unwrap_or(false) => {
                let p = self.pending.remove(i);
                if !r.get("deduped").and_then(|v| v.as_bool()).unwrap_or(false) {
                    let what = p.key.clone().unwrap_or_else(|| p.cmd.get("op").and_then(|o| o.as_str()).unwrap_or("?").to_string());
                    let age = engine.now() - p.at;
                    self.log(engine, "forwarded", json!({"input": what, "ageMs": crate::util::num(age)}));
                }
            }
            _ => { self.pending[i].forwarding = false; }
        }
    }

    // ---------- handlers for the peer's requests ----------
    pub fn handle_sync(&mut self, engine: &mut Engine, body: &Value) -> Value {
        let now = engine.now();
        if let Some(st) = body.get("station").and_then(|v| v.as_str()) {
            if st != self.station { return json!({"station": self.station, "node": self.node, "rank": self.rank, "wrongStation": true}); }
        }
        self.peer.last_seen = Some(now);
        if let Some(n) = body.get("node").and_then(|v| v.as_str()) {
            self.peer.node = Some(n.to_string());
            self.peer.rank = body.get("rank").and_then(|v| v.as_i64());
        }
        if self.role == "leader" {
            if let Some(m) = body.get("matched").and_then(|v| v.as_array()) {
                for seq in m.iter().filter_map(|x| x.as_u64()) { if let Some(r) = self.recent.iter_mut().find(|r| r.seq == seq) { r.claimed = true; } }
            }
            if body.get("role").and_then(|v| v.as_str()) == Some("leader") {
                let ot = body.get("term").and_then(|v| v.as_i64()).unwrap_or(0);
                let or = body.get("rank").and_then(|v| v.as_i64()).unwrap_or(i64::MAX);
                let on = body.get("node").and_then(|v| v.as_str()).unwrap_or("").to_string();
                self.resolve_two_leaders(engine, ot, or, &on);
            }
        }
        let mut out = json!({"station": self.station, "node": self.node, "rank": self.rank, "term": self.term, "role": self.role});
        if self.role == "leader" {
            self.prune_recent(now);
            let with_looks = body.get("looksTag").and_then(|v| v.as_str()) != Some(engine.looks_tag.as_str());
            out["snapshot"] = engine.export_state(with_looks);
            out["recent"] = json!(self.recent.iter().map(|r| json!({"seq": r.seq, "key": r.key, "ageMs": crate::util::num(now - r.at)})).collect::<Vec<_>>());
        }
        out
    }

    pub fn handle_apply(&mut self, engine: &mut Engine, body: &Value) -> R {
        if let Some(st) = body.get("station").and_then(|v| v.as_str()) {
            if st != self.station { return Ok(json!({"ok": false, "message": format!("Wrong station: this copy runs {}", self.station)})); }
        }
        if self.role != "leader" { return Ok(json!({"ok": false, "notLeader": true, "role": self.role})); }
        let cmd = body.get("cmd").cloned().unwrap_or(json!({}));
        if let Some(k) = body.get("dedupeKey").and_then(|v| v.as_str()) {
            let now = engine.now();
            let dd = self.s.dedupe_ms;
            if let Some(r) = self.recent.iter_mut().find(|r| !r.claimed && r.key == k && r.at >= now - dd) {
                r.claimed = true;
                return Ok(json!({"ok": true, "deduped": true}));
            }
        }
        self.exec_local(engine, &cmd)
    }

    pub fn handle_promote(&mut self, engine: &mut Engine, body: &Value) -> Value {
        if let Some(st) = body.get("station").and_then(|v| v.as_str()) {
            if st != self.station { return json!({"ok": false, "message": format!("Wrong station: this copy runs {}", self.station)}); }
        }
        if let Some(snap) = body.get("snapshot").filter(|s| s.is_object()) {
            engine.import_state(snap, true);
            if snap.get("looks").is_some() { engine.looks_dirty = true; }
        }
        self.term = self.term.max(body.get("term").and_then(|v| v.as_i64()).unwrap_or(0));
        self.pending.clear();
        let from = body.get("from").and_then(|v| v.as_str()).unwrap_or("peer").to_string();
        self.set_role(engine, "leader", &format!("handed over by {}", from), true);
        json!({"ok": true, "node": self.node, "term": self.term})
    }

    /// Hand the lead to the peer on purpose: returns (new term, body for /api/peer/promote), or a refusal.
    pub fn prepare_handover(&self, engine: &Engine) -> Result<(i64, Value), Value> {
        if self.role != "leader" { return Err(json!({"ok": false, "message": format!("Copy {} is not leading.", self.node)})); }
        if self.standalone { return Err(json!({"ok": false, "message": "No peer configured."})); }
        if !self.peer.ok { return Err(json!({"ok": false, "message": "The other copy is not answering."})); }
        let term = self.term + 1;
        Ok((term, json!({"station": self.station, "from": self.node, "term": term, "snapshot": engine.export_state(true)})))
    }
    pub fn finish_handover(&mut self, engine: &mut Engine, term: i64, result: Result<Value, String>, by: &str) -> Value {
        match result {
            Ok(r) if r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) => {
                self.term = term;
                let pn = self.peer.node.clone().unwrap_or_default();
                self.set_role(engine, "follower", &format!("handed over to {} by {}", pn, by), true);
                self.last_peer_ok = Some(engine.now());
                json!({"ok": true, "leader": pn, "term": term})
            }
            _ => json!({"ok": false, "message": "The other copy refused the handover."}),
        }
    }

    pub fn status(&self, now: f64) -> Value {
        json!({
            "node": self.node, "role": self.role, "term": self.term, "standalone": self.standalone, "takeovers": self.takeovers,
            "pending": self.pending.len(),
            "peer": if self.standalone { Value::Null } else { json!({
                "node": self.peer.node, "role": self.peer.role, "term": self.peer.term, "ok": self.peer.ok,
                "lastOkMsAgo": self.peer.last_ok.map(|t| crate::util::num(now - t)), "rttMs": self.peer.rtt_ms.map(crate::util::num), "error": self.peer.error,
            }) },
        })
    }
}
