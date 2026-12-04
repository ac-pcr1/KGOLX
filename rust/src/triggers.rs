//! Trigger map: what a RossTalk line or a contact closure does (same as src/triggers.js).
use crate::engine::{Engine, Opts, R};
use serde_json::{json, Value};

fn s<'a>(a: &'a Value, k: &str) -> Option<&'a str> { a.get(k).and_then(|v| v.as_str()) }

/// Run one trigger action from config.triggers against the engine.
pub fn run_action(engine: &mut Engine, action: Option<&Value>, source: &str, by: &str) -> R {
    let a = match action { Some(a) if a.is_object() => a, _ => return Ok(json!({"ok": false, "message": "No action mapped"})) };
    let o = Opts::by(source, if by.is_empty() { source } else { by });
    // Rundown actions, for whatever the PCR sends playlist cues with: {"rundown": "go"|"next"|"back"|"cue"}, optional "row".
    if let Some(k) = a.get("rundown").and_then(|v| v.as_str()) {
        let row = a.get("row").filter(|v| !v.is_null()).map(crate::util::to_num);
        return match k.to_ascii_lowercase().as_str() {
            "go" => engine.rundown_go(row, &o),
            "next" => engine.rundown_cue(None, 1.0),
            "back" => engine.rundown_cue(None, -1.0),
            "cue" => engine.rundown_cue(row, 0.0),
            _ => Ok(json!({"ok": false, "message": "Rundown action is go, next, back or cue"})),
        };
    }
    if let Some(t) = s(a, "panic") { return engine.panic(t, &o); }
    if let Some(t) = s(a, "release") { return engine.release(t, &o); }
    if let Some(on) = a.get("onair") { return engine.set_on_air(s(a, "space").unwrap_or(""), crate::util::truthy(on), &o); }
    if let (Some(sp), Some(c)) = (s(a, "space"), s(a, "chase")) { return engine.fire_chase(sp, c, &o, None); }
    if let (Some(sp), true) = (s(a, "space"), a.get("stopChase").map(crate::util::truthy).unwrap_or(false)) { return engine.stop_chase(sp, &o, "stopped"); }
    if let (Some(sp), Some(l)) = (s(a, "space"), s(a, "look")) { return engine.fire(sp, l, &o, None); }
    Ok(json!({"ok": false, "message": "Action not understood"}))
}

fn words(text: &str) -> Vec<&str> { text.split_whitespace().collect() }

/// Parse one RossTalk line. Mapped strings win; then the built-in commands.
pub fn handle_rosstalk(engine: &mut Engine, triggers: &Value, line: &str, by: &str) -> Option<R> {
    let text = line.trim_end_matches(['\r', '\n']);
    if text.trim().is_empty() { return None; }
    if let Some(m) = triggers.get("rosstalk").and_then(|r| r.get(text)) { return Some(run_action(engine, Some(m), "rosstalk", by)); }
    let w = words(text);
    let o = Opts::by("rosstalk", by);
    let all = |x: &str| if x.eq_ignore_ascii_case("all") { "all".to_string() } else { x.to_string() };
    let r = match w.as_slice() {
        ["GPI", n] if n.chars().all(|c| c.is_ascii_digit()) => run_action(engine, triggers.get("gpi").and_then(|g| g.get(*n)), "gpi", by),
        ["CC", k] if k.split('/').count() == 3 && k.split('/').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit())) =>
            run_action(engine, triggers.get("cc").and_then(|g| g.get(*k)), "cc", by),
        ["LOOK", sp, l] => engine.fire(sp, l, &o, None),
        ["CHASE", sp, c] => engine.fire_chase(sp, c, &o, None),
        ["STOPCHASE", sp] => engine.stop_chase(sp, &o, "stopped"),
        ["ONAIR", sp, v] if *v == "0" || *v == "1" => engine.set_on_air(sp, *v == "1", &o),
        [r, g] if r.eq_ignore_ascii_case("RUNDOWN") && g.eq_ignore_ascii_case("GO") => engine.rundown_go(None, &Opts::by("rundown", by)),
        [r, g, n] if r.eq_ignore_ascii_case("RUNDOWN") && g.eq_ignore_ascii_case("GO") && n.chars().all(|c| c.is_ascii_digit()) =>
            engine.rundown_go(n.parse::<f64>().ok(), &Opts::by("rundown", by)),
        [r, d] if r.eq_ignore_ascii_case("RUNDOWN") && (d.eq_ignore_ascii_case("NEXT") || d.eq_ignore_ascii_case("BACK")) =>
            engine.rundown_cue(None, if d.eq_ignore_ascii_case("NEXT") { 1.0 } else { -1.0 }),
        [r, c, n] if r.eq_ignore_ascii_case("RUNDOWN") && c.eq_ignore_ascii_case("CUE") && n.chars().all(|c| c.is_ascii_digit()) =>
            engine.rundown_cue(n.parse::<f64>().ok(), 0.0),
        ["PANIC", t] => engine.panic(&all(t), &o),
        ["RELEASE", t] => engine.release(&all(t), &o),
        _ => {
            engine.log("unmapped", json!({"source": "rosstalk", "text": text.chars().take(120).collect::<String>()}));
            Ok(json!({"ok": false, "message": "Unmapped RossTalk command"}))
        }
    };
    Some(r)
}

/// Contact closures. A GPI-to-network box (or the simulator) sends "CLOSE n" / "OPEN n" over UDP.
pub fn handle_closure(engine: &mut Engine, triggers: &Value, n: i64, state: &str, by: &str) -> R {
    let map = triggers.get("closures").and_then(|c| c.get(n.to_string()));
    let Some(map) = map else {
        engine.log("unmapped", json!({"source": "closure", "input": n, "state": state}));
        return Ok(json!({"ok": false, "message": format!("Closure {} not mapped", n)}));
    };
    if state == "open" {
        return match map.get("onOpen") { Some(o) => run_action(engine, Some(o), "closure", by), None => Ok(json!({"ok": true, "ignored": true})) };
    }
    run_action(engine, Some(map), "closure", by)
}
