//! Every change to the lighting goes through one command shape (same as src/commands.js), so either copy
//! can run it or hand it to the other as JSON.
use crate::config::LookDef;
use crate::engine::{Engine, Opts, SensorMode, R};
use crate::triggers::{handle_closure, handle_rosstalk};
use crate::util::{b64_decode, to_num, truthy};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn st<'a>(c: &'a Value, k: &str) -> &'a str { c.get(k).and_then(|v| v.as_str()).unwrap_or("") }
fn opt_num(c: &Value, k: &str) -> Option<f64> { c.get(k).filter(|v| !v.is_null()).map(to_num) }
fn opt_bool(c: &Value, k: &str) -> Option<bool> { c.get(k).filter(|v| !v.is_null()).map(truthy) }

/// Commands that come from a trigger (a switcher, a closure, Companion, a panel button) go in the trigger-to-look log
/// with the input that sent them and what they did.
const TRIGGER_OPS: [&str; 10] = ["fire", "onair", "panic", "release", "chase", "stopChase", "rundownGo", "rundownCue", "rosstalk", "closure"];

/// {source, input, by} for the trigger log (describeInput in src/commands.js).
pub fn describe_input(cmd: &Value) -> Value {
    use crate::rigedit::js_str;
    let src = cmd.get("source").filter(|v| truthy(v)).map(|v| js_str(Some(v))).unwrap_or_else(|| "api".into());
    let op = st(cmd, "op");
    let input = match op {
        "rosstalk" => format!("RossTalk \"{}\"", js_str(cmd.get("text").filter(|v| truthy(v))).chars().take(80).collect::<String>()),
        "closure" => format!("Closure {} {}", js_str(cmd.get("n")), if st(cmd, "state") == "open" { "open" } else { "close" }),
        _ => {
            let who = match src.as_str() { "companion" => "Companion", "panel" => "Panel", "rundown" => "Rundown", "api" => "API", "system" => "System", o => o };
            let what = if let Some(l) = cmd.get("look").filter(|v| truthy(v)) { format!(" {}", js_str(Some(l))) }
                else if let Some(c) = cmd.get("chase").filter(|v| truthy(v)) { format!(" {}", js_str(Some(c))) }
                else if op == "onair" { if cmd.get("on").map(truthy).unwrap_or(false) { " on".into() } else { " off".into() } }
                else { String::new() };
            let sp = cmd.get("space").filter(|v| truthy(v)).map(|v| format!(" ({})", js_str(Some(v)))).unwrap_or_default();
            format!("{} {}{}{}", who, op, what, sp)
        }
    };
    let by = cmd.get("by").filter(|v| truthy(v)).map(|v| js_str(Some(v))).unwrap_or_else(|| src.clone());
    json!({"source": if op == "rosstalk" || op == "closure" { op.to_string() } else { src }, "input": input, "by": by.chars().take(60).collect::<String>()})
}

/// cmd = {op, ...args, source, by, override, broadcast?}
pub fn exec(engine: &mut Engine, triggers: &Value, cmd: &Value) -> R {
    if !TRIGGER_OPS.contains(&st(cmd, "op")) { return run(engine, triggers, cmd); }
    let prev = engine.begin_trigger();
    let r = run(engine, triggers, cmd);
    let (ok, err) = match &r { Ok(v) => (Some(v), None), Err(e) => (None, Some(e.as_str())) };
    engine.end_trigger(prev, describe_input(cmd), ok, err);
    r
}

fn run(engine: &mut Engine, triggers: &Value, cmd: &Value) -> R {
    let source = cmd.get("source").and_then(|v| v.as_str()).unwrap_or("api");
    let by = cmd.get("by").and_then(|v| v.as_str()).unwrap_or(source);
    let o = Opts::by(source, by).with_override(cmd.get("override").map(truthy).unwrap_or(false));
    let space = st(cmd, "space");
    match st(cmd, "op") {
        "fire" => engine.fire(space, st(cmd, "look"), &o, opt_num(cmd, "fade")),
        "onair" => engine.set_on_air(space, cmd.get("on").map(truthy).unwrap_or(false), &o),
        "panic" => engine.panic(if space.is_empty() { "all" } else { space }, &o),
        "release" => engine.release(if space.is_empty() { "all" } else { space }, &o),
        "trim" => engine.set_trim(space, st(cmd, "group"), to_num(cmd.get("value").unwrap_or(&Value::Null)), &o),
        "trimStep" => {
            let cur = engine.space(space)?.trims.get(st(cmd, "group")).copied().unwrap_or(0.0);
            engine.set_trim(space, st(cmd, "group"), cur + opt_num(cmd, "step").unwrap_or(0.0), &o)
        }
        "cct" => engine.set_cct(space, to_num(cmd.get("kelvin").unwrap_or(&Value::Null)), &o),
        "cctAll" => engine.set_cct_all(to_num(cmd.get("kelvin").unwrap_or(&Value::Null)), &o),
        "sensor" => engine.sensor_reading(space, to_num(cmd.get("lux").unwrap_or(&Value::Null))),
        "sensorMode" => {
            let m = cmd.get("mode").cloned().unwrap_or(json!({}));
            let mode = SensorMode { auto: opt_bool(&m, "auto"), hold: opt_bool(&m, "hold"), trim: opt_num(&m, "trim"), floor: opt_num(&m, "floor"), ceiling: opt_num(&m, "ceiling") };
            engine.set_sensor_mode(space, &mode, &o)
        }
        "keepOn" => engine.touch(space, &o),
        "link" => { let to = cmd.get("to").and_then(|v| v.as_str()); engine.set_link(space, to, &o) }
        "saveLook" => {
            let def: LookDef = serde_json::from_value(cmd.get("def").cloned().unwrap_or(json!({}))).map_err(|e| format!("Bad look: {}", e))?;
            engine.save_look(space, st(cmd, "look"), &def, &o.by, st(cmd, "note"))
        }
        "saveCurrent" => {
            let note = cmd.get("note").and_then(|v| v.as_str()).unwrap_or("Saved from current output");
            engine.save_current_as_look(space, st(cmd, "look"), cmd.get("label").and_then(|v| v.as_str()), &o.by, note)
        }
        "capture" => {
            // frames travel with the command (base64), so whichever copy leads saves what this copy saw
            let mut frames = BTreeMap::new();
            if let Some(f) = cmd.get("frames").and_then(|v| v.as_object()) {
                for (u, b) in f { if let (Ok(u), Some(b)) = (u.parse::<u16>(), b.as_str()) { frames.insert(u, b64_decode(b)); } }
            }
            engine.capture_look(space, st(cmd, "look"), &frames, cmd.get("label").and_then(|v| v.as_str()), &o.by, None)
        }
        "deleteLook" => engine.delete_look(space, st(cmd, "look"), &o.by),
        "preview" => {
            let def = match cmd.get("def").filter(|v| v.is_object()) {
                Some(v) => Some(serde_json::from_value::<LookDef>(v.clone()).map_err(|e| format!("Bad look: {}", e))?),
                None => None,
            };
            engine.set_preview(space, def.as_ref(), &o, cmd.get("fade").and_then(|v| v.as_f64()))
        }
        "rundown" => engine.set_rundown(cmd.get("rows"), &o.by),
        "rundownCue" => engine.rundown_cue(opt_num(cmd, "row"), opt_num(cmd, "step").unwrap_or(0.0)),
        "rundownGo" => engine.rundown_go(opt_num(cmd, "row"), &o),
        "rollback" => engine.rollback(space, st(cmd, "look"), to_num(cmd.get("version").unwrap_or(&Value::Null)), &o.by),
        "chase" => engine.fire_chase(space, st(cmd, "chase"), &o, opt_bool(cmd, "loop")),
        "stopChase" => engine.stop_chase(space, &o, "stopped"),
        "universePriority" => engine.set_universe_priority(cmd["universe"].as_i64().unwrap_or(0), cmd.get("priority").and_then(|v| v.as_i64()), &o.by),
        "lookPlayback" => engine.set_look_playback(space, st(cmd, "look"), cmd.get("priority"), cmd.get("intensity"), &o.by),
        "rig" => engine.edit_rig(space, st(cmd, "action"), cmd.get("args").unwrap_or(&Value::Null), &o.by, o.override_),
        "tsl" => engine.set_tsl(space, cmd.get("tsl").filter(|v| !v.is_null()), &o.by),
        "programmerPin" => engine.set_programmer_pin(cmd.get("access").filter(|v| !v.is_null()), &o.by),
        "rosstalk" => handle_rosstalk(engine, triggers, st(cmd, "text"), &o.by).unwrap_or_else(|| Ok(json!({"ok": false, "message": "Empty RossTalk line"}))),
        "closure" => {
            let n = to_num(cmd.get("n").unwrap_or(&Value::Null)) as i64;
            handle_closure(engine, triggers, n, if st(cmd, "state") == "open" { "open" } else { "close" }, &o.by)
        }
        other => Err(format!("Unknown command: {}", other)),
    }
}

/// The identity of a broadcast input, for matching the same press seen by both copies.
pub fn input_key(cmd: &Value) -> String {
    match st(cmd, "op") {
        "rosstalk" => format!("rosstalk|{}", st(cmd, "text")),
        "closure" => format!("closure|{}|{}", crate::util::num(to_num(cmd.get("n").unwrap_or(&Value::Null))), st(cmd, "state")),
        op => format!("{}|{}", op, cmd),
    }
}
