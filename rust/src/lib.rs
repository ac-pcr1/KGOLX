//! KGOLX studio lighting controller, Rust build.
//! Same config file, HTTP and WebSocket API, saved-looks format and director panel as the Node version.
pub mod util;
pub mod config;
pub mod engine;
pub mod rig;
pub mod access;
pub mod station;
pub mod triggers;
pub mod commands;
pub mod peer;
pub mod sacn;
pub mod ws;
pub mod http;
pub mod server;
