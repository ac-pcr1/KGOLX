# Studio lighting controller (prototype)

One controller for every lit space: Studio, Green Screen VR, Interview, Rooftop and the Flash cameras (Flashcam, Tricaster/Stream, East37). It is
meant to replace both the Q server and Eos for day-to-day running. Looks and hits fire from the switcher (RossTalk),
contact closures, Stream Decks (Companion) or the director panel, and go out as sACN. Two copies run side by side and
take over from each other. Live levels go out on a WebSocket so KGO 3D can light its virtual studios to match.

One codebase serves any station. Everything station-specific (the product name and branding, spaces, universes,
patch, looks, hits, triggers, tally, panel tabs) lives in that station's own folder, `stations/<id>/`. The same code
runs as KGO LX at KGO and KFSN LX at KFSN (Fresno: a main studio and one FlashCam for now). See "Stations" and
"Forking for a station" below.

Everything here runs locally with simulated studios. No outside services, no dependencies: Node 20 or newer only.
A Rust build of the same controller, with the same config, API and panel, is in `rust/` (see `rust/README.md`).

## Run it

```
node src/server.js --sim                    # the default station (stations/default, KGO here)
node src/server.js --station=kfsn --sim     # KFSN
```

- Director panel: http://localhost:8080/
- sACN output monitor: http://localhost:8080/monitor
- Live feed for visualizers: ws://localhost:8080/ws
- RossTalk: TCP 7788. Contact closures: UDP 7789. sACN out: universes 1 to 11, priority 150.

`--sim` starts the looks named in the station file's `simulation` block, and a simulated light sensor for any space
that has one (KGO's rooftop: move it from the Rooftop tab). Without it the controller starts dark and waits for
triggers.

Other options: `--station=kgo` (or `LX_STATION=kgo`; with neither, the id in `stations/default`),
`--config=path/to/station.json` (any file in place of a named station), `--port=8080`, `--data=dir` (saved looks,
state and the event log; default `stations/<station>/data/`, or `data/<station>/` where an older copy already saved),
`--unicast=10.x.x.x` (send sACN to one node instead of multicast), `--iface=10.x.x.x` (network card for multicast),
`--no-sacn`, `--token=secret` (require a token on every command; GET commands take `&token=`; both copies need the
same token), `--programmer-timeout=30` (minutes without Setup work before a programmer tab locks again),
`--programmer-pin=1234` (sets the Setup PIN at start if none is set yet) and `--clear-programmer-pin` (forgets it; see
Programmer setup below) and `--node=A --peer=http://other-copy:8080` (run
as one of two copies, see Redundancy below).

Try it from a terminal while the panel is open:

```
node tools/send.js rosstalk "macro on STUDIO_A-ATG"
node tools/send.js rosstalk "GPI 2"
node tools/send.js closure 2 close
node tools/send.js closure 8 close        # work light everywhere
node tools/send.js rosstalk "macro on STUDIO_A-HIT2"   # Super Bowl hit
```

Tests: `npm test` (engine, hits, RossTalk, closures, sACN capture from a fake Eos, WebSocket feed, rollback, the
two-copy failover in memory with a fake clock and with two real server processes, and the station profiles: every
station file loads, every trigger in it lands, KFSN fails over mid-hit, a new space added in config alone works, and
a KFSN server answers the panel, Companion, RossTalk and the feed).

Demo without a server: `npm run demo` writes `dist/demo-kgo.html` (also `dist/demo.html`) and `dist/demo-kfsn.html`,
one file per station with the panel and the engine running in the browser, plus `-rundown`, `-deck` and `-edit-a/b/c`
copies that open on one view or Edit layout. Good for showing people; nothing leaves the page.

## How it decides

- **Universes**: Studio (space id `main`) comes from the KGO Eos show: 1 house lighting on direct dimmers, 2 talent,
  3 set, 4 overflow (empty in the show). The other spaces get one universe each: Green Screen 5, Interview 6,
  Rooftop 7, Flash 1 to 4 (Flashcam, Tricaster/Stream, East37, spare) on 8 to 11; those are still placeholders.
  A space's `universe` applies to all its groups; a group's own `u` overrides it.
- **Looks** are per space, in the station file (`stations/kgo/station.json`), as group levels or as DMX addresses
  (`channels`, percent). Studio's looks are imported from Eos (see below): dayparts Morning, Midday, Afternoon,
  Afternoon 2, Night, and specials ATG, Dubs ATG, Election, BTH, Promo, Interview.
- **Effects** (Studio): a short bank of sports and promo effects from the Eos effects: 49ers FX, Warriors FX,
  Rainbow FX and Promo Flash. A hit's steps change only the addresses or groups they name, so talent light stays as
  the look had it. A hit runs for its set time and then fades back to the look that was up; a looping hit runs until
  stopped; Stop ends either early. Hits obey on-air lockout like looks, are refused while the work light is on, and the
  work light stops a running hit. Firing a look ends a hit. Every start and stop is logged.
- **On-air lockout**: when a space is on air (closure 1, the `ONAIR` RossTalk command, or the panel), the panel and
  Stream Decks are refused. The switcher, GPIs, closures and the rundown still fire. The panel can override after a
  confirm; every override is logged.
- **Work light** (panic): instant, sent 50 above the universe's sACN priority (200 at the usual 150) so it wins over
  everything. Release fades back to the
  look that was up.
- **Timed shutoff**: each space has an idle time (Interview 90 min, Rooftop 60, Green Screen 120, FlashCams 4 h,
  Studio never). A warning shows 5 minutes before; "Keep on" resets it. Never while on air.
- **Rooftop sensor**: ambient lux maps to a level on a curve, smoothed over about a minute, then the output blends
  between the two presets either side of that level (so 65% sits between P2 and P3). Trim, hold, floor and ceiling
  on the Rooftop tab.
- **Green screen trims**: backing evenness, talent key and spill/backlight, each plus or minus 50% on top of the look.
- **Color temperature**: per space, or "Match color temp" in the header sets every space with CCT control at once.
- **Version history**: saving over a look keeps the old one. Rollback copies an old version forward as a new
  version, so nothing is ever lost. Everything lands in the station's the station's `events.log` (one JSON line per event).
- **Capture from Eos**: fire a cue on Eos, then Looks & history > name it > "Capture from Eos". The controller
  listens to sACN from other consoles on its universes and saves what Eos is sending as the look.
- **Redundancy**: two copies of the controller back each other up. See below.

## Stations

Every station runs the same code. Each station has a folder of its own, and nothing outside it names a station:

```
stations/
  default               one line: the station a copy runs with no --station (kgo here)
  kgo/
    station.json        the station profile (below)
    brand/logo.svg      the logo the profile names
    eos.map.json        how its Eos show imports
    eos.report.md       the last import's report (not in git: it lists the show's labels)
    fixtures/           fixture profiles only this station uses (optional; config/fixtures/ is shared)
    data/               saved looks, Setup edits, state and the event log (made at run time, not in git)
  kfsn/
    station.json
    brand/logo.svg
```

The station file holds everything that differs:

| Block | What it holds |
| --- | --- |
| `station` | `id` (matches the folder name) and the station's name, shown beside the product name |
| `product` | `name` (`KGO LX`, `KFSN LX`: every page, the browser tab, the status page, the Companion export, the console and the sACN source name), `short`, `colour` (`#rrggbb`, the title colour) and `logo` (a file in the station folder, served at `/brand/logo`) |
| `controller` | ports, sACN source name and priorities, redundancy timing |
| `panel` | `studio` (the space the Studio page, Stream Deck map and rundown work on), tabs in order (`{id, label, spaces: [...]}`), optional notes under a space's controls |
| `simulation` | starting looks for `--sim` and the demo page only |
| `spaces` | each lit space: universe, channel groups, looks, and optionally dayparts, specials, presets, hits and chases, trims, CCT, a light sensor, idle shutoff |
| `triggers` | RossTalk strings, GPIs, Companion `CC` buttons and contact closures, each mapped to an action |

A space's `tsl` block (TSL destination and index) and `priority` (sACN), its fixtures, groups and palettes, and its
looks all live here too, so the patch, palettes, tally destinations and Companion export are the station's own.

`stations/kgo/` is KGO. `stations/kfsn/` is KFSN: a Main Studio on universes 1 and 2 (talent, set) with placeholder
dayparts, two specials and two placeholder hits, and one FlashCam on universe 3. All of KFSN's patch, looks, hits and
macro names are placeholders until KFSN sends its show file or patch sheet. Its `_site` notes hold what is public
about the studio (Studio B, opened October 2022: a curved set by Devlin Design Group built by Unit 11, lit by Bill
Holshevnikoff with Brightline fixtures, four LED walls including a 20 ft panoramic wall, Ross CamBots). Fixture
models and DMX modes wait on a site visit, and the Brightline fixtures may be replaced, so the patch stays a
placeholder until then.

The panel builds itself from the file: a space with dayparts, specials or presets gets those rows, one with chases gets
the Hits row, trims, a light sensor and CCT get their controls, and several on/off spaces on one tab show as a grid of
cards. Redundancy, hits, Companion and the live feed work the same for every station. Both copies of a pair must run
the same station: a copy refuses a peer running another station's file and says so in the health line.

The controller checks the station file before it starts and refuses to run if a trigger, tab, daypart, special, preset
or hit names a space, look or chase that isn't there (listing every problem), so a typo shows up at startup rather than
as a dead button on air. Two spaces patched on the same universe and channel start, with a warning.

### Adding a space or a station

Adding a space is a change to the station file only; no code changes:

1. Add the space to `spaces`. The least it needs:
   ```json
   {
     "id": "weather", "name": "Weather Wall", "kind": "set", "universe": 4, "priority": 150, "idleShutoffMin": 120,
     "groups": { "key": { "ch": "1-6" }, "fill": { "ch": "7-12" } },
     "presets": ["standard", "severe"],
     "looks": {
       "standard": { "label": "Standard", "fade": 2, "groups": { "key": 80, "fill": 50 } },
       "severe":   { "label": "Severe weather", "fade": 1, "groups": { "key": 100, "fill": 70 } },
       "work":     { "label": "Work light", "fade": 0, "groups": { "key": 100, "fill": 100 } },
       "off":      { "label": "Off", "fade": 2, "groups": {} }
     }
   }
   ```
   `id` is what triggers, Companion URLs and the feed use. Use a universe of its own (or a group's `u` to share one).
   Optional: `dayparts`/`specials`/`presets` (rows of look buttons), `hits` with `chases` (copy one from KGO's main
   studio), `trims`, `cct`, `sensor` (copy KGO's rooftop). An on/off space (a FlashCam) is `"kind": "onoff"` with
   looks `on`, `off` and `work`.
2. Map its triggers under `triggers` if the switcher, a GPI or a closure should fire it, for example
   `"macro on KFSN-WX-SEVERE": { "space": "weather", "look": "severe" }`.
3. Optional: add it to a tab in `panel.tabs`. A space in no tab gets a tab of its own at the end; a second FlashCam
   goes in the existing FlashCam tab's `spaces` list to share its grid.
4. Restart both copies (stop the follower first, then hand over and restart the other). Check the console for
   warnings.

A new station is a new folder: copy `stations/kfsn/` to `stations/<id>/`, set `station.id` to `<id>`, set
`product.name`, `colour` and the logo in `brand/`, and edit its spaces and triggers. Run it with `--station=<id>`;
`npm test` checks every station in `stations/`, and `npm run demo` builds a demo page for it. Older checkouts kept
the file at `config/stations/<id>.json` and saved data in `data/<id>/`; both still load until moved.

## Forking for a station

For now every station runs this one codebase. A station that wants to change the code for itself can fork it later,
and keep taking fixes from here:

1. Fork the repo. Keep your own `stations/<id>/` folder and put your id in `stations/default`. Delete the other
   stations' folders if you like; nothing else refers to them.
2. Put every station-specific change in your folder: the profile, logo, Eos map, extra fixture profiles. The core
   (`src/`, `public/`, `rust/`, `tools/`, `config/fixtures/`) names no station, and a test (`core code names no
   station`) fails if it ever does, so a core fix never touches your folder.
3. Pull fixes: `git remote add upstream <this repo>`, then `git fetch upstream` and `git merge upstream/main` (or
   rebase). Your folder and upstream's core don't overlap, so these merge cleanly; the one file both sides may
   touch is `stations/default`, and yours wins.
4. A code change you make that other stations would want: send it back as a pull request against the core, without
   your station folder.

## Priority

Two kinds, as on a console: sACN priority decides between sources on the network, playback priority decides between
looks inside the controller.

- **sACN priority, per universe.** Each universe goes out at one priority, 150 unless set. A programmer sets it on
  PATCH (the sACN PRIORITY bar under the universe), 11 to 190; STATION DEFAULT goes back to the station file's (the
  highest `priority` of the spaces on that universe). It is saved with the rig and goes to the peer copy. Everything
  else keeps its spacing from it: the work light (panic) goes out 50 higher, up to 200; the backup copy 10 lower; the
  backup copy in panic 40 higher. So the leading controller always wins over the backup, and panic over both. Set a
  universe below 100 to let another console (Eos at 100) take it over, or higher to keep this controller on top of one.
- **Playback priority, per look (1 to 10, 5 normal).** Looks stack in the order they are fired, as on an Eos fader
  stack. A look at a higher priority keeps every address it names, whatever is fired after it at a lower priority, until
  a base look clears the stack. At equal priority the latest look wins (LTP), as before.
- **Intensity merge, per look (LTP or HTP, LTP normal).** An HTP look's intensity merges with the looks at its
  priority by the higher level; its colour and other parameters stay latest takes precedence.
- **Where:** PLAYBACK under Setup lists every look in a space with its priority and HTP/LTP; each change saves a new
  version of the look (so it rolls back with it) and follows the on-air edit lock. A look that isn't at the normal
  settings shows it on its Studio tile (P8, HTP) and in EDIT.
- **Submasters** aren't built yet; when they are they will default to HTP, as on Eos.

API (programmer): `GET /api/setup/universes`, `POST /api/setup/universe/<u>/priority {"priority": 11-190 | null}`,
`POST /api/spaces/<space>/looks/<look>/playback {"priority": 1-10, "intensity": "ltp" | "htp"}`. Both builds.

## Redundancy: two copies

Run one copy on each of two machines:

```
node src/server.js --node=A --peer=http://LX-B:8080
node src/server.js --node=B --peer=http://LX-A:8080
```

- **One leads, one follows.** The leader runs every command and sends sACN at each universe's priority (150 unless set). The follower
  copies the leader's whole state five times a second (looks, fades in progress, hits, on air, trims, sensor, saved
  looks) and sends the same levels 10 lower (140), so a node that loses the leader's stream is already hearing the same look.
- **Both hear every trigger.** Point switchers, GPI boxes and Companion at both copies (or at a shared address).
  The leader runs each RossTalk line or closure; the follower holds it until it sees the leader ran it, forwards it if
  the leader missed it, and runs it itself if it takes over first. Panel and Companion commands sent to the follower
  are passed to the leader. A cue is run once, not twice.
- **Takeover.** If the leader stops answering for 1.5 s (`controller.redundancy.failoverMs`), the follower takes over
  at the next term, carrying on whatever was up, hits mid-chase included. Each takeover is logged with its reason, shows
  in the header (Copy A · LEADING / following / syncing) and the health line, and in Companion at
  `/api/companion-peer`.
- **A copy that restarts** sends nothing while it syncs. If the other copy is leading it copies its state and follows;
  it never takes the lead back on its own. If nobody answers within 3 s (`startupGraceMs`) it leads alone with the
  last look it saved (`state.json` in the station's data folder).
- **Handover** on purpose (before maintenance): "Hand over to B" in the panel's health line, or
  `POST /api/peer/handover`. The lights don't change.
- **If both copies stop**, there is no third source any more (Eos is no longer part of failover). What the lights do
  then is up to each node's loss-of-data setting: hold last look, fade, or go dark. Set the nodes to hold last look,
  and check that on the real nodes, since this prototype has not been tested on them.
- **Eos capture** stays as a tool: Looks & history > Capture from Eos still records a cue from Eos as a look.

## Control room: tally, key feedback, status and the trigger log

The controller sends its state back out, so the control room sees what is live without asking the lighting position.

- **TSL UMD to the multiviewer.** Each space's live look as under-monitor text (`STUDIO: NIGHT + ATG`, `WORK LIGHT`,
  `FX 49ERS`) with tallies: red on air, green live, amber work light. TSL 3.1 (18-byte packets, 16 characters; tally 1
  on air, 2 live, 3 work light) or TSL 5.0 (UTF-16 text; left tally on air, right tally live or work light), over UDP or
  TCP (TSL 5 over TCP is DLE/STX framed). Set per space in the station file (`"tsl": {"protocol": "udp", "host":
  "10.0.0.50", "port": 4003, "version": "3.1", "index": 6, "label": "STUDIO"}`) or on Setup > TALLY, which replaces it on
  both copies. Sent on every change and every 2 seconds; only the leading copy sends, so after a takeover the other
  copy picks it up. `--no-tsl` turns it off.
- **Stream Deck keys lit by the live look.** `GET /api/companion/vars` answers every space's live look, on air, work
  light and hit as flat JSON (`main__night: 1`, `main_onair: 1`, `main_label: "NIGHT + ATG"`), and
  `GET /api/companion/tally?space=main&look=night` (or `fx=niners`, or `what=onair|panic`) answers `1` or `0`. Poll either
  from Companion's Generic HTTP module into a variable and add a "variable = 1" feedback per key, so a look fired from
  the switcher, a closure or the panel lights its key too, not just the last press. `tools/companion-map.js` writes the
  URL and variable for every key.
- **Status page.** `http://<controller>:8080/status`, open to anyone with no PIN and read only: each space's live look
  and on-air state; each universe's sACN priority from this copy, the other sACN sources seen on it and who wins (red
  when another source outranks this controller); which copy leads and the peer link; the RossTalk and closure listeners; the TSL
  destinations and the last text sent. STATUS in the panel's top bar opens it. JSON: `GET /api/status`.
- **Trigger-to-look log.** Every input that can change the lighting (RossTalk lines and GPI/CC, contact closures,
  Companion, panel buttons, the rundown) is logged with where it came from and what it did: `RossTalk "GPI 3" from
  rosstalk 10.1.2.3: Studio: Night`, or `refused (on-air lockout)`, or `Not mapped to anything`. The status page shows
  the last 50 (from the leading copy); `GET /api/triggers?n=100&source=closure`; each also goes to `data/events.log`
  as a `trigger` line.

All of this runs the same on the Rust build.

There is deliberately no Live/Blind mode: the controller plays recorded looks for broadcast. EDIT is blind until PREVIEW, which
puts the edit on output (off air only) before UPDATE or FIRE.

## Stream Deck through Companion

Use Companion's **Generic HTTP** module pointed at the controller, one GET per button:

| Button | URL |
| --- | --- |
| Night | `http://CONTROLLER:8080/api/fire?space=main&look=night` |
| ATG | `http://CONTROLLER:8080/api/fire?space=main&look=atg` |
| FlashCam 1 on | `http://CONTROLLER:8080/api/fire?space=flashcam1&look=on` |
| Work light all | `http://CONTROLLER:8080/api/panic` (release: `/api/release`) |
| Backing trim +5% | `http://CONTROLLER:8080/api/trim?space=greenscreen&group=backing&step=5` |
| FX: 49ers FX | `http://CONTROLLER:8080/api/chase?space=main&chase=niners` |
| FX: Super Bowl | `http://CONTROLLER:8080/api/chase?space=main&chase=superbowl` |
| FX: Series (loops) | `http://CONTROLLER:8080/api/chase?space=main&chase=series` |
| FX: Flash | `http://CONTROLLER:8080/api/chase?space=main&chase=flash` |
| Stop hit | `http://CONTROLLER:8080/api/chase/stop?space=main` |

The URLs are the same at every station, with that station's space ids (KFSN: `main` and `flashcam1`). `/api/chase` with no `space` uses the station's first space with hits. Add `&loop=1` to run any hit until stopped. For a button label that shows what's up, poll
`http://CONTROLLER:8080/api/companion/main` (plain text such as `Night · ON AIR` or `FX: Sports FX · 14s`), and
`/api/companion-peer` for which copy leads. To light keys from what is live, see Control room above. Companion's own RossTalk listener also works: map `CC page/row/col` under
`triggers.cc`. Either copy answers these; the follower passes them to the leader.

### Stream Deck Studio (1RU) map and dials

The deck in use is the Elgato Stream Deck Studio: 32 keys in two rows of 16, a push dial at each end, driven by
Companion. `node tools/companion-map.js [station] --base=http://10.x.x.x:8080` writes `dist/companion-<station>.json`
and `.md`: every key's row, column, label and GET URL, page by page. STUDIO puts talent across the top row and
scenic plus effects along the bottom, with AIR and BLACK OUT always bottom right; the top-right key flips to
B STUDIOS (every secondary space's looks, OFF last). The Stream Deck monitor view draws the same map.

The dials turn to pick and push to fire: turning only moves a pointer, so nothing changes on air until the push.

| Dial | Turn | Push | Text for the dial's strip |
| --- | --- | --- | --- |
| Left: STUDIO CUE | `/api/dial?dial=studio&step=-1` / `step=1` (talent, then scenic) | `/api/dial/push?dial=studio` (on-air lockout applies) | `/api/companion-dial/studio` |
| Right: B STUDIO | `/api/dial?dial=b&step=-1` / `step=1` (every B-studio look) | `/api/dial/push?dial=b` | `/api/companion-dial/b` |

`dial=<space id>` walks one space's looks. The first turn starts from what is live.

On the switcher, hits are `macro on STUDIO_A-HIT1` to `HIT4` and `macro on STUDIO_A-HITSTOP`, plus the built-in
`CHASE main niners` and `STOPCHASE main`. Closure 5 fires 49ers FX and closure 6 stops it (placeholder inputs).

## Shared rundown

The rundown is one cue list on the controller, saved with its state and copied to the peer. With no list saved it is
the Studio's dayparts. Any of these move it, so whatever the PCR ends up sending playlist cues with can drive it:

| From | GO (fire NEXT, then move NEXT on) | NEXT / BACK | Fire or cue row n |
| --- | --- | --- | --- |
| RossTalk | `RUNDOWN GO` | `RUNDOWN NEXT` / `RUNDOWN BACK` | `RUNDOWN GO n` / `RUNDOWN CUE n` |
| Trigger map (GPI, CC, closures, mapped RossTalk strings) | `{"rundown": "go"}` | `{"rundown": "next"}` / `"back"` | `{"rundown": "go", "row": n}` / `{"rundown": "cue", "row": n}` |
| HTTP (Companion, a playlist that sends URLs) | `GET /api/rundown/go` | `GET /api/rundown/next` / `back` | `GET /api/rundown/go?row=n` |
| Panels | `POST /api/rundown/go` | `POST /api/rundown/cue {"step": 1}` | `POST /api/rundown/cue {"row": n}` |

RossTalk and the trigger map fire through the on-air lock as automation does; the HTTP and panel routes get the on-air
lockout (`override=1` after a confirm). `GET /api/rundown` returns the list, `POST /api/rundown {"rows": [...]}` replaces it
(`{"rows": null}` goes back to the dayparts), and `GET /api/companion-rundown` is the text for a NEXT button.

## On-air edit lock

While a space is ON AIR, nothing in Edit reaches its output without an explicit fire. PREVIEW is refused (no override)
and going on air ends a preview already up. Saving or rolling back a look that is live keeps the new version, but output
holds the version that was fired; Edit shows it as HELD until the look is fired again, from any panel, trigger or the
rundown. Off air, saving a live look updates output as before.

## PREVIEW, UPDATE and FIRE in Edit

Editing is BLIND by default: changes stay on screen (red, MANUAL) and off output. **PREVIEW** puts the unrecorded
levels on output while you work, off air only. **UPDATE** (or **RECORD** for a new look) saves a version; on a live look
off air that version goes straight to output. **FIRE** sends the recorded look to output with its fade. If there are
unrecorded changes it asks: FIRE RECORDED or UPDATE + FIRE. On air it asks first (FIRE ON AIR), and firing is what
releases a HELD version. While it runs the button reads FIRING then FADING with a percentage, a bar under it fills over
the look's fade time and ends at LIVE with the version, a toast says what went out, and the look shows LIVE (or FADING)
in the looks list, in the header and on Studio. The fire response carries `version`, `fade` and `onAir`, and
`/api/looks/:space/:look/history` gives each version as both `v` and `version`.

## Importing the Eos show

`tools/eos-import.js` reads an Eos ASCII export (File, Export, ASCII on the console) and rewrites the Studio space of
the KGO station file. What maps where lives in `stations/kgo/eos.map.json`; edit that, not the station file, and rerun:

    node tools/eos-import.js KGO_Studio.asc            # dry run
    node tools/eos-import.js KGO_Studio.asc --write    # writes stations/kgo/station.json and stations/kgo/eos.report.md

- Patch: every fixture is rendered through its Eos personality to DMX addresses, so a look is a list of addresses and
  levels. Virtual-intensity fixtures (Cineo, LED tape and similar) get their colour emitters scaled by intensity.
- Looks: a cue, or cues layered the way the Eos macros run faders (the later list takes the channels it holds).
  Intensity comes from each cue's tracked levels; other parameters track through the list from home, and palette and
  preset references are looked up.
- Groups: each Eos group becomes one controller group per universe it touches.
- Palettes: the intensity, colour and preset palettes, with the values recorded per fixture (focus and beam palettes
  are left out; KGO has no moving lights). See Programmer setup.
- Hits: Eos effects become chases on a base look (palette steps, flashes, a six-hue stand-in for rainbow effects).
- The report (`stations/kgo/eos.report.md`, not in git) lists the patch, what was imported, every labelled cue left out,
  and the questions still open. The raw show export is not kept in the repo.
- Work lights: the map's `workLights` names the work light group (Eos group 69, Work Lights). The Studio holds it at
  zero in every look except the `work` look, since work lights normally come up only once the broadcast day is over.
  The looks keep the levels Eos recorded. The report lists every cue that has work lights up, so they can be taken
  out on the console. The current show has them up in the seven talent base cues: SW 20%, SE 100%, Tungsten North
  Backstage 20%.
- Not carried over: dimmer curves, effects running inside a look, and Eos fade profiles (the controller crossfades every
  address linearly, including snap parameters).

## Work lights

Work lights default to off in every look. A space with `"workLights": {"group": "work_lights", "inLooks": "off"}`
holds that group at zero unless one of these brings them up:

- **Work look:** the look up is `work`, or is marked `"workLights": true`. In the layered Studio, the work look adds
  the work lights over whatever is up, and the next talent base look takes them out again.
- **WORK LIGHT button:** the work light (panic) is on. It brings the work look up on its own.
- **Preview:** a look being previewed in Edit that has `"workLights": true`.

The KGO Studio has this set, with the work look labelled "Work lights (end of day)". Stations without a work light
group (KFSN today) are unchanged.

## Live feed for KGO 3D and other visualizers

Connect to `ws://CONTROLLER:8080/ws`. The feed is read only: it never takes commands.

Messages from the controller (JSON text frames):

- `hello` on connect: `{type, protocol: 1, controller, station: {id, name}, role, node, spaces: [{id, name, kind, groups: {key: {u, ch: [..]}}, cct}], universes}`
- `levels` up to 20 times a second while anything is fading, once a second otherwise:
  `{type, seq, t, station, spaces: {main: {master, groups: {key: 85, fill: 60, ...}, cct: 5600, work, look, onAir, fading, chase}}}`.
  Levels are percent. `work` is true while the work light is on; `chase` names the hit running, or is null.
  Both copies serve the same feed, so a visualizer can connect to either.
- `state` when anything changes (looks, on air, trims, sensor, shutoff timers): the same object `/api/state` returns.
- `event` for each log entry (fires, refusals, overrides, saves, rollbacks).

Messages you can send:

- `{type: "hello", client: "KGO 3D"}` names you in the panel's health line.
- `{type: "subscribe", universes: true}` adds raw DMX per universe to every `levels` message (base64, with its sACN
  priority).
- `{type: "subscribe", patch: true}` sends each space's patch once: fixtures, fixture types, groups, the work light
  group, and the looks. It also turns universes on. `public/lx-fixtures.js` then decodes every fixture's intensity
  and colour by Eos channel.
- `{type: "render", space, look}` answers with `{type: "render", space, look, label, universes}`. That is the look's
  levels on their own, rendered without firing it, so nothing changes in the studio. KGO 3D's look preview uses it.
- `{type: "ping"}`.

The feed sends whole universes when they change, up to 20 times a second while anything fades and once a second
otherwise. It doesn't send deltas: four universes come to about 3 KB a message.

A minimal client:

```js
const ws = new WebSocket('ws://localhost:8080/ws');
ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', client: 'My visualizer' }));
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.type !== 'levels') return;
  const main = m.spaces.main;               // percent, 0-100
  keySpot.intensity = main.groups.key / 100 * 2;
  cyc.material.emissive.setRGB(main.groups.cycR / 100, main.groups.cycG / 100, main.groups.cycB / 100);
};
```

### KGO 3D lighting link

The Studios viewer has a live link of its own: kgo3D draft PR 6 (`feat/lighting-link-live`), in the viewer's
Lighting tab.

- **Fixtures:** they match by Eos channel, so 108 of the model's 112 Studio 1 fixtures follow the controller.
- **LED set colour:** it lights the set pieces, with 19 channels placed and 27 on pieces the model doesn't have yet.
- **Green screen lamps:** they follow the Green Screen groups.
- **Work lights:** they sit 20 ft above the grid and cast the grid's shadow. They follow the work light channels.
- **Preview:** any look can be previewed there without firing it.

The drop-in below came first and still works for the roof deck viewer.

`public/kgo3d-lighting-link.js` is a drop-in for the KGO 3D site, written to its add-on pattern (load it after a
viewer's script, like `lib/control-room.js`). Nothing in the KGO 3D repo has been changed. To try it, copy the file
to `lib/` and add `<script src="../lib/kgo3d-lighting-link.js"></script>` after the viewer, or let `tools/build.py`
add it the way it adds the control-room tag.

It stays idle until linked: a **Lighting** button (bottom right) asks for the feed address, or open a viewer with
`?lx=ws://CONTROLLER:8080/ws`. The address is remembered on that device. Then:

- **Roof deck viewer**: the Set A and Set B studio fixtures (the viewer's `STUDIO` spot lights) follow the
  Rooftop space's key level, with the viewer's own 1.5 s dimmer ease. Unlink and the viewer's sun-based level returns.
- **Studio 1 (900 Front)**: the viewer has no studio lights, so the link makes the set glow: `SET_fixtures` by the
  look's overall level, downlights and portrait glow by practicals, `SET_walls` by the cyc colour, set surfaces by
  key with colour temperature, `SET_greenscreen` by the green screen backing, and `FlashCam_desk` by FlashCam 1.
- The mapping is a table at the top of the file (`MAP`), or set `window.KGO_LX_MAP` before it loads.
- Other stations: the feed is the same, and rules for spaces a station doesn't have are skipped (a KFSN feed leaves
  the roof deck on its own sun-based level). A KFSN viewer would set its own `KGO_LX_MAP`; `hello.station` says which
  station is talking.
  `window.KGOLighting.on(fn)` hands every message to your own code for anything else.

It was tested against a stand-in page using KGO 3D's own `lib/three.min.js` and the same globals the viewers use,
not inside the real viewers, which need a GPU browser.

## Programmer setup: patch, groups and palettes

Patching, groups, palettes, look editing and the controller's config are for the lighting programmer only. Operators
in the control rooms see STUDIO, B STUDIOS and LOG, nothing else.

- **No sign-in to run the show:** STUDIO, B STUDIOS, LOG, the panels, the Stream Deck, Companion and the PCR triggers
  are open to the control room, as they are today. There are no user accounts.
- **One shared programmer PIN unlocks Setup:** open `http://<controller>:8080/setup`. The first time, it asks for a PIN
  (4 to 12 characters, typed on its keypad or a keyboard); after that it asks for that PIN. There is nothing to put in a
  config file or environment variable. The PIN is kept hashed (PBKDF2) with the rig in `rig.json` and goes to the peer
  copy, so one PIN works on both controllers. CHANGE PIN on CONFIG asks for the current PIN and a new one.
- **Unlocked:** that tab shows EDIT, PATCH, GROUPS, PALETTES, sACN and CONFIG beside the operator pages. It locks again
  on LOCK, when the tab closes, or after 30 minutes without Setup work (`--programmer-timeout`). Nothing on the
  operator page links there. Changes made unlocked show in the log as Programmer, and so do unlocks, locks, PIN changes
  and wrong PINs (with the address they came from).
- **Enforced by the controller, not just hidden:** every Setup route, `GET /api/config` and the look editing routes
  (save, capture, delete, preview, rollback) answer 403 without an unlocked session in the `x-lx-programmer` header.
  Five wrong PINs in a minute from one address get 429 for a minute. Firing looks, on air, panic, trims, the rundown,
  Companion and the KGO 3D feed are unchanged.
- **Forgot the PIN:** restart the leading copy once with `--clear-programmer-pin`; the next visit to `/setup` asks for a
  new one. (Anyone who reaches `/setup` while no PIN is set can set it, so set one at install.)
- **PATCH:** a grid of all 512 addresses of one universe, 32 to a row, the way console patch screens show it (Eos's
  patch by address, grandMA's and Onyx's patch grids). Each fixture fills its footprint in a colour for its mode, with
  its channel number on its first address; another space's fixtures on the same universe show hatched grey; the free
  ranges are listed under the grid with their sizes. To add fixtures, pick the mode, how many and the first channel,
  then place them before patching:
  - **FLOW INTO GAPS** (Eos's "next available"): from a start address (1, or the free address or range clicked), each
    fixture takes the next free run it fits in. GAP AFTER EACH leaves that many addresses empty after each one
    (grandMA's offset), and KEEP TOGETHER puts the whole batch in one unbroken block.
  - **PICK ADDRESSES:** click a free address on the grid for each fixture in turn, or type the start addresses.

  The grid previews every planned fixture: green where it fits, red where it doesn't, and the reason beside the form
  (overlaps channel 909 at 5, runs past 512, no room left, channel already patched). PATCH stays off until all of them
  fit, and the batch is patched all or nothing. Click a patched fixture to see its addresses and groups, edit or
  delete it; LIST shows every fixture in a filterable table. Modes come from the rig and from the profile library in
  `config/fixtures/`; library profiles stay marked UNCONFIRMED until checked on a real fixture. DELETE first lists the
  groups it comes out of and the looks that recorded it; those looks get a new version without it, so ROLLBACK brings
  it back.
- **GROUPS:** create, rename and delete groups, add and take out channels (`101-110, 205`). A group plays on one
  universe, like the imported Eos groups. The work-light, CCT, trim and hit groups are locked.
- **PALETTES:** Intensity, Colour and Preset palettes (the Eos IP, CP and PR numbers). The Eos import brings in the
  show's palettes (17 IP, 19 CP, 4 PR today), with each fixture's recorded values. A palette made here holds values
  for every fixture that has those parameters. In EDIT, the PALETTES strip applies one to the selected groups; palettes
  with nothing recorded for those fixtures are dimmed. Looks keep the palette number (`"palettes": {"group":
  {"cp": "15"}}`), so updating a palette updates every look that uses it, as on Eos. Focus and beam palettes are
  allowed in the data for rigs with moving lights; KGO has none, so the screen leaves them out.
- **Where edits live:** on the controller in the station's `data/rig.json`, copied to the peer, and sent to the KGO 3D
  link (`patch` messages go again after each edit). RESET TO STATION FILE drops a space's edits. Edits follow the
  on-air lockout. Re-importing the Eos show changes the station file, not `rig.json`.
- **Rust build:** the same Setup: patch grid, groups, palettes, universe priority, look playback priority, tally
  destinations and RESET, with the same checks, messages and on-air lockout, and the same `rig.json` (the PIN record
  too, so the two builds share it). `node tools/parity.js` runs both builds side by side and compares them.

API (all need an unlocked session except whoami, unlock, lock and setting the first PIN): `GET /api/setup/whoami`,
`POST /api/setup/unlock {"pin"}` (answers a session), `POST /api/setup/lock`, `POST /api/setup/pin {"pin", "current"}`,
`GET /api/setup/<space>/rig`,
`POST /api/setup/<space>/<action>` with `{"args": {...}}` for addFixture, editFixture, deleteFixture, createGroup,
editGroup, deleteGroup, assign, unassign, savePalette and deletePalette, `POST /api/setup/<space>/check/<action>` (what
it would touch, nothing changed) and `POST /api/setup/<space>/reset`.

## Files

- `stations/<id>/`: one folder per station (profile, branding, Eos map, saved data); `stations/default` names the
  station a copy runs by default
- `src/station.js`: checks a station file, works out the product name, panel tabs and simulation start;
  `src/stations.js`: where each station's files live
- `src/engine.js`: looks, fades, lockout, work light, shutoff, sensor, trims, CCT, versions, hits, state snapshots
  (also runs in the browser)
- `src/rig.js`: the patch, groups and palettes, and the programmer's edits to them; `src/profiles.js`: the fixture
  profile library (`config/fixtures/`)
- `src/peer.js`: the two-copy logic (roles, terms, takeover, matching triggers, handover)
- `src/commands.js`: one command shape for every change, so either copy can run it or pass it on
- `src/server.js`: HTTP API, director panel, WebSocket feed, main loop
- `src/triggers.js`: the trigger map; `src/inputs.js`: RossTalk and closure listeners; `src/sacn.js`: E1.31 send and
  receive; `src/ws.js`: WebSocket server
- `rust/`: the same controller in Rust
- `public/`: director panel, output monitor, demo backend, KGO 3D link
- `tools/`: test sender, demo builder, Eos importer; `config/fixtures/`: the shared fixture profile library; `test/`: tests

## Not built yet

- KFSN's real patch, looks, hits and switcher macro names: waiting on KFSN.
- Green Screen, Interview, Rooftop and Flash patches: still placeholders (the Eos show patches the chroma and
  interview sets inside Studio's universes 2 and 3).
- MOS rundown device for ENPS/iNews: for now the rundown fires through OverDrive/switcher RossTalk, closures or URLs
  (see Shared rundown); which PCR system sends the playlist cues is still open.
- A real light sensor: the rooftop takes readings at `POST /api/spaces/rooftop/sensor {"lux": n}`; a sensor box
  (for example an IoCore2 0-10 V input) would post there.
- Per-person logins: by design there are none; the show runs without sign-in, and Setup has one shared PIN.
- Failover tested on real nodes and switches (it is tested here between two processes on one machine), and each
  node's behaviour when both copies stop.

## Panel v2

`/` is the Studio control page for the control rooms, with a VIEW switch in the Studio bar over the same live state.
Each panel remembers its view; TILES is the default.

- **TILES:** talent tiles (each brings its set, as the Eos macros did), scenic overlays, effects, and the B studios the
  PCR calls on request on the right. B-studio buttons stay live while the Studio is on air.
- **RUNDOWN:** one cue per row, a Studio talent look or a B-studio look. GO fires the NEXT row; Space is GO in this
  view. EDIT RUNDOWN adds, orders and removes rows and shows each row's playlist command (RossTalk
  `LOOK <space> <look>`, or `GET /api/fire?space=..&look=..`). The rundown lives on the controller, so every panel,
  the Stream Deck and PCR triggers share one list and one NEXT (see Shared rundown).
- **STREAM DECK:** the monitor for the PC beside the Stream Deck Studio: what is live, and the deck itself, two rows of
  16 keys with a push dial at each end, drawn from `public/v2/deckmap.js` (the same map the Companion export uses).
  Keys and dials are clickable; each key's Companion URL is in its tooltip.

`rundown.html` and `deck.html` open the same page on that view. Behind the nav: B STUDIOS (every secondary space on
one page) and LOG. The programmer's tab (`/setup`, see Programmer setup) adds EDIT, PATCH, GROUPS, PALETTES, sACN (live
output per universe, every address labelled from the patch) and CONFIG (read only, plus CHANGE PIN).
The first panel is still at `legacy.html`.

EDIT has a LAYOUT switch for the group controls, remembered per panel: **FADERS** (the default: short up/down
console faders in banks by area, level above, name below; the mouse wheel trims), **ROWS** (numbered rows with a level
bar, nudge keys and an Eos-style command line such as `3 @ 50`, `1 thru 4 @ full` or `keys @ +10`) and **GRID**
(numbered tiles by area with their fixture type, an Eos-style keypad and a level wheel). The grid keypad takes
`[targets] @ [level] ENTER`, where targets are tile numbers, `a THRU b`, `+` and `−`; targets with no `@` just select,
FULL and OUT finish at once, and `@ + 10` trims. The computer keyboard drives it with Eos's keyboard letters: digits,
A, @ or `*` for At, T for Thru, F for Full, O for Out, `=` or `+` for +, `-` for −, Shift+`=` for +% and Shift+`-` for
−% (10% a press), Enter, Backspace for Clear, Shift+Backspace or Esc to clear the line, Page Down / Page Up for Next /
Last and Ctrl+L for Select Last; each key shows its letter, and the arrow keys turn the wheel. The wheel's knob turns and the levels move as it is dragged or scrolled, with
a FINE (1% a click) and COARSE (5% a click) switch. Areas are TALENT, SET, FIXTURE TYPES, HOUSE and OTHER, guessed from
the group's name unless the group sets `"area"` in the station file. Eos groups split across universes show as one
control. Every layout shares per-fixture parameters in DMX values, preview, record, update, delete, history and
rollback.

Levels use ETC Eos data colours: red for manual (changed here, not recorded; the MANUAL tag shows it), blue for up and
green for down against the previous look in the list, magenta for tracked (unchanged), grey for nothing there. The
sACN view and the B STUDIOS cards colour live output the same way against the last value seen, lighter while moving.
