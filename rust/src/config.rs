//! A station file (stations/<id>/station.json), shared with the Node version. Unknown keys (notes like "_about") are ignored.
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Deserialize)]
pub struct Config {
    #[serde(default)]
    pub controller: Controller,
    pub spaces: Vec<SpaceCfg>,
    #[serde(default)]
    pub triggers: Value,
    /// The whole file as read: station checks, panel tabs and the simulation start work on it.
    #[serde(skip)]
    pub raw: Value,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Controller {
    pub name: Option<String>,
    pub http_port: Option<u16>,
    pub rosstalk_port: Option<u16>,
    pub closure_udp_port: Option<u16>,
    #[serde(default)]
    pub sacn: SacnCfg,
    pub default_fade_sec: Option<f64>,
    pub shutoff_warn_min: Option<f64>,
    #[serde(default)]
    pub redundancy: Redundancy,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SacnCfg {
    pub source_name: Option<String>,
    pub backup_priority: Option<u8>,
    pub panic_priority: Option<u8>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Redundancy {
    pub poll_ms: Option<f64>,
    pub failover_ms: Option<f64>,
    pub startup_grace_ms: Option<f64>,
    pub forward_after_ms: Option<f64>,
    pub replay_max_age_ms: Option<f64>,
    pub dedupe_ms: Option<f64>,
    pub match_window_ms: Option<f64>,
    pub recent_keep_ms: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceCfg {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub kind: Option<String>,
    pub priority: Option<u8>,
    pub universe: Option<Value>,
    pub idle_shutoff_min: Option<f64>,
    #[serde(default)]
    pub groups: IndexMap<String, GroupCfg>,
    #[serde(default)]
    pub looks: IndexMap<String, LookDef>,
    pub trims: Option<IndexMap<String, String>>,
    pub cct: Option<CctCfg>,
    pub sensor: Option<SensorCfg>,
    pub dayparts: Option<Vec<String>>,
    pub specials: Option<Vec<String>>,
    pub presets: Option<Vec<String>>,
    pub hits: Option<Vec<String>>,
    /// Latest takes precedence: each look holds only the addresses it names and stacks on what is up.
    #[serde(default)]
    pub ltp: bool,
    #[serde(default)]
    pub sections: Option<Value>,
    /// Work lights held at zero in every look but the work look (inLooks "off").
    #[serde(default)]
    pub work_lights: Option<WorkLightsCfg>,
    /// May hold notes ("_about"); only objects with steps are chases.
    #[serde(default)]
    pub chases: IndexMap<String, Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkLightsCfg {
    pub group: String,
    #[serde(default)]
    pub in_looks: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GroupCfg {
    pub u: Option<Value>,
    pub ch: Value,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
pub struct LookDef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fade: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<f64>,
    #[serde(default)]
    pub groups: IndexMap<String, f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<IndexMap<String, f64>>,
    // a chase step's timing
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold: Option<f64>,
    // layered (ltp) spaces: which layer, whether it clears the stack, and looks fired after it
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then: Option<Vec<String>>,
    /// The work look: keeps the work lights up where the space holds them off in looks.
    #[serde(default, rename = "workLights", skip_serializing_if = "Option::is_none")]
    pub work_lights: Option<bool>,
    /// Palette references: {group or "fx:101-110": {ip, cp, pr, fp, bp: palette number}}, played after groups and channels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub palettes: Option<Value>,
    /// Playback priority, 1-10 as an Eos cue list; 5 when unset. A higher-priority look keeps the addresses it names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    /// Intensity merge: "htp" takes the higher intensity at equal priority; latest takes precedence ("ltp") when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intensity: Option<String>,
}

pub const LOOK_PRIORITY_DEFAULT: i64 = 5;
impl LookDef {
    pub fn playback_priority(&self) -> i64 { self.priority.unwrap_or(LOOK_PRIORITY_DEFAULT) }
    pub fn htp(&self) -> bool { self.intensity.as_deref() == Some("htp") }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CctCfg {
    pub group: String,
    pub min: f64,
    pub max: f64,
    pub default: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SensorCfg {
    pub curve: Vec<(f64, f64)>,
    pub smoothing_sec: Option<f64>,
    pub floor: Option<f64>,
    pub ceiling: Option<f64>,
    pub fade_sec: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChaseDef {
    pub label: Option<String>,
    pub run_sec: Option<f64>,
    #[serde(default, rename = "loop")]
    pub looped: bool,
    pub return_fade_sec: Option<f64>,
    pub steps: Vec<LookDef>,
}

pub fn load(path: &std::path::Path) -> Result<Config, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {}", path.display(), e))?;
    let raw: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {}", path.display(), e))?;
    from_value(raw).map_err(|e| format!("{}: {}", path.display(), e))
}

pub fn from_value(raw: Value) -> Result<Config, String> {
    let mut c: Config = serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
    c.raw = raw;
    Ok(c)
}
