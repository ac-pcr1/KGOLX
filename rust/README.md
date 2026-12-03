# Studio lighting controller, Rust build

The same controller as the Node version in `src/`, as one native binary. It reads the same station files
(`stations/<id>/station.json`), serves the same director panel (`public/`), answers the same HTTP and WebSocket
API, writes the same saved-looks, event log and state files, and speaks the same copy-to-copy protocol.
So Companion buttons, the KGO 3D lighting link script and the panel work unchanged against either build,
and a Rust copy and a Node copy can even back each other up.

## Build

Rust 1.75 or newer.

```
cd rust
cargo build --release
```

The binary is `target/release/studio-lx` (`studio-lx.exe` on Windows). It has no runtime dependencies.

## Run

Run it from the project folder, or anywhere with `--root` pointing at the folder that holds `config/` and
`public/`. It also finds that folder on its own when the binary sits inside it.

```
studio-lx --station=kgo                       # KGO, one copy
studio-lx --station=kfsn --sim                # KFSN with simulated starting looks, no hardware needed
studio-lx --node=A --peer=http://10.0.0.12:8080   # copy A of a pair
studio-lx --node=B --peer=http://10.0.0.11:8080   # copy B of a pair
```

The options are the Node build's: `--station`, `--config`, `--data`, `--port`, `--rosstalk`, `--closures`,
`--node`, `--peer`, `--token` (or `LX_TOKEN`), `--host`, `--unicast`, `--iface`, `--sim`, `--no-sacn`,
`--no-rosstalk`, `--no-closures`. One extra: `--root` (or `LX_ROOT`) for the project folder.

Each station keeps its own data in `data/<station>/` (looks.json, events.log, state.json), the same files the
Node build uses, so you can switch builds without losing saved looks.

On SIGINT or SIGTERM (Ctrl+C, `systemctl stop`) it logs the stop and sends sACN stream-terminated packets so
the other copy's output takes over at once.

## What is the same, and what differs

Same: every route under `/api/` (including the Companion GETs and `/api/peer/*`), the `/ws` feed messages
(`hello`, `state`, `levels`, `event`, `pong`), on-air lockout, panic and release, hits, CCT, sensor, idle
shutoff, saved looks with versions and rollback, capture from sACN, station profiles and panel tabs.

Differs: the binary prints "(Rust)" after the version on start-up. Everything a client can see is the same.

## Tests

```
cd rust
cargo test
```

- `tests/engine.rs`: the engine tests from `test/engine.test.js`
- `tests/peer.rs`: the two-copy failover tests from `test/peer.test.js`, on a fake clock
- `tests/station.rs`: the station-profile tests from `test/station.test.js`
- `tests/server.rs`: the real binary over the network: the KFSN server test, two Rust copies failing over
  mid-hit, a copy for another station refused as the peer, and a Rust copy paired with a Node copy (skipped
  when `node` is not installed)

## Source

- `src/engine.rs`: looks, fades, hits, on-air lockout, panic, CCT, sensor, shutoff, saved looks
- `src/station.rs`: station file checks, panel tabs, simulation start
- `src/triggers.rs`, `src/commands.rs`: RossTalk and closure mapping, the one command shape
- `src/peer.rs`: the two-copy protocol, with network calls outside the lock
- `src/sacn.rs`, `src/ws.rs`, `src/http.rs`: sACN out and in, the WebSocket feed, HTTP
- `src/server.rs`, `src/main.rs`: the running controller and its options
