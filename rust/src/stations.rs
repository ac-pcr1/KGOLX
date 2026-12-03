//! Where each station's files live, the same as src/stations.js: everything a station owns sits in one folder,
//! so a station that forks the repo changes only its own folder and the core stays the same as upstream.
//!
//!   stations/<id>/station.json   the station profile (product name and branding, spaces, patch, looks, triggers...)
//!   stations/<id>/brand/         logo and other branding the profile names
//!   stations/<id>/eos.map.json   how its Eos show imports (if it has one)
//!   stations/<id>/fixtures/      fixture profiles only this station uses (config/fixtures is shared)
//!   stations/<id>/data/          saved looks, Setup edits, state and the event log (made at run time, not in git)
//!   stations/default             one line: the station to run with no --station or LX_STATION
//!
//! Older checkouts kept config/stations/<id>.json and data/<id>/; both still load.
use std::fs;
use std::path::{Path, PathBuf};

fn good_id(s: &str) -> bool { !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') }

pub fn station_ids(root: &Path) -> Vec<String> {
    let mut ids: Vec<String> = vec![];
    if let Ok(d) = fs::read_dir(root.join("stations")) {
        for e in d.filter_map(|x| x.ok()) {
            let n = e.file_name().to_string_lossy().to_string();
            if good_id(&n) && e.path().join("station.json").is_file() { ids.push(n); }
        }
    }
    if let Ok(d) = fs::read_dir(root.join("config/stations")) {
        for e in d.filter_map(|x| x.ok()) {
            let n = e.file_name().to_string_lossy().to_string();
            if let Some(id) = n.strip_suffix(".json") { if !ids.iter().any(|x| x == id) { ids.push(id.to_string()); } }
        }
    }
    ids.sort();
    ids
}

/// The station to run with no --station: LX_STATION, then stations/default, then the only station there is.
pub fn default_station(root: &Path, env: Option<String>) -> Option<String> {
    if let Some(s) = env.filter(|s| !s.is_empty()) { return Some(s); }
    if let Ok(s) = fs::read_to_string(root.join("stations/default")) { let s = s.trim(); if good_id(s) { return Some(s.to_string()); } }
    let ids = station_ids(root);
    if ids.len() == 1 { ids.into_iter().next() } else { None }
}

pub fn station_dir(root: &Path, id: &str) -> PathBuf { root.join("stations").join(id.to_lowercase()) }

pub fn station_file(root: &Path, id: &str) -> PathBuf {
    let now = station_dir(root, id).join("station.json");
    let old = root.join("config/stations").join(format!("{}.json", id.to_lowercase()));
    if now.exists() || !old.exists() { now } else { old }
}

pub fn data_dir_for(root: &Path, id: &str) -> PathBuf {
    let now = station_dir(root, id).join("data");
    let old = root.join("data").join(id.to_lowercase());
    if now.exists() || !old.exists() { now } else { old }
}

/// A file the profile names (the logo), kept inside the station's own folder.
pub fn brand_file(base: &Path, rel: Option<&str>) -> Option<PathBuf> {
    let rel = rel.filter(|r| !r.is_empty())?;
    let rp = Path::new(rel);
    if rp.is_absolute() || rp.components().any(|c| matches!(c, std::path::Component::ParentDir)) { return None; }
    let ext = rp.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).unwrap_or_default();
    if !["svg", "png", "jpg", "jpeg", "webp"].contains(&ext.as_str()) { return None; }
    let p = base.join(rp);
    if p.is_file() { Some(p) } else { None }
}

pub fn mime_of(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("svg") => "image/svg+xml", Some("png") => "image/png", Some("jpg") | Some("jpeg") => "image/jpeg", Some("webp") => "image/webp",
        _ => "application/octet-stream",
    }
}
