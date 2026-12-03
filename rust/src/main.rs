//! kgolx: the controller binary. Same options as `node src/server.js`, for example
//!   kgolx --station=kfsn --sim
//!   kgolx --node=A --peer=http://10.0.0.12:8080
fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(kgolx::server::run(argv));
}
