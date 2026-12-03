// Redundancy: two copies of the controller back each other up. Pure JavaScript with no Node imports,
// so the logic can be tested with a fake clock and an in-memory link between two copies.
//
// Roles
//   syncing   just started: sends no DMX until it has the peer's state, or knows the peer is gone
//   leader    runs every command and sends DMX at the space priority (150)
//   follower  copies the leader's state every poll and sends the same levels at the backup priority (140)
//
// Rules
//   - Both copies receive every RossTalk line and closure. The leader runs it. The follower holds it
//     as pending until the leader's next answer shows the same input was run; if not, it forwards it,
//     and on takeover it runs anything still pending.
//   - Panel, Companion and HTTP commands sent to the follower are passed to the leader.
//   - A copy that starts up never leads while the peer is leading: it copies the peer's state first.
//   - If both end up leading (a network split heals), the higher term wins, then the lower rank (A).
//   - The follower takes over when the leader has not answered for failoverMs.
//   - Nothing hands the lead back automatically; use handover() so the switch happens when you choose.
import { inputKey } from './commands.js';

const DEFAULTS = { pollMs: 200, failoverMs: 1500, startupGraceMs: 3000, forwardAfterMs: 800, replayMaxAgeMs: 3000, dedupeMs: 2000, matchWindowMs: 1500, recentKeepMs: 5000 };

export class PeerNode {
  // opts: { node, engine, exec(cmd) -> result, transport, now, settings, persisted, onRole }
  // transport: { sync(body), apply(body), promote(body) } -> Promise<response>; omit for a single copy.
  constructor(opts) {
    this.node = String(opts.node || 'A').toUpperCase();
    this.rank = opts.rank ?? (this.node.charCodeAt(0) - 64); // A=1, B=2
    this.engine = opts.engine;
    this.exec = opts.exec;
    this.transport = opts.transport || null;
    this.now = opts.now || (() => Date.now());
    this.s = { ...DEFAULTS, ...(opts.settings || {}) };
    this.station = opts.station || opts.engine?.station?.id || 'default'; // both copies must run the same station file
    this.persisted = opts.persisted || null; // last state this copy saved, for a restart with no peer
    this.onRole = opts.onRole || (() => {});
    this.term = this.persisted?.term || 0;
    this.startedAt = this.now();
    this.lastPeerOk = null;
    this.peer = { node: null, rank: null, role: null, term: null, ok: false, lastOk: null, lastSeen: null, rttMs: null, error: null };
    this.recent = [];        // leader: broadcast inputs it ran {seq, key, at, claimed}
    this.seq = 0;
    this.pending = [];       // follower: inputs not yet seen run by the leader {id, key, cmd, at, forwarding}
    this.pid = 0;
    this.matched = new Set(); // follower: leader seqs already matched to one of our inputs
    this.toReport = [];      // follower: seqs to tell the leader we matched
    this.polling = false;
    this.takeovers = 0;
    this.role = null;
    if (!this.transport) this._setRole('leader', 'single copy, no peer configured', { log: false });
    else this._setRole('syncing', 'starting', { log: false });
  }

  get standalone() { return !this.transport; }

  _log(type, data) { this.engine.log(type, { node: this.node, term: this.term, ...data }); }

  _setRole(role, reason, { log = true } = {}) {
    const prev = this.role;
    this.role = role;
    this.engine.outputRole = role;
    this.engine.passive = role !== 'leader';
    if (log && prev !== role) this._log(role === 'leader' ? 'takeover' : 'role', { from: prev, to: role, reason });
    if (role === 'leader' && prev && prev !== 'leader') this.takeovers++;
    this.onRole(role, prev, reason);
  }

  // ---------- commands ----------
  async submit(cmd) {
    if (this.role === 'leader') return this._execLocal(cmd);
    if (cmd.broadcast) {
      // the leader got this too; hold it until we see the leader ran it
      this.pending.push({ id: ++this.pid, key: inputKey(cmd), cmd, at: this.now(), forwarding: false });
      return { ok: true, pending: true };
    }
    try {
      const r = await this.transport.apply({ station: this.station, from: this.node, cmd });
      if (r && r.notLeader) throw new Error('peer is not leading');
      return r;
    } catch (e) {
      this.pending.push({ id: ++this.pid, key: null, cmd, at: this.now(), forwarding: false });
      return { ok: true, queued: true, message: `The leading copy is not answering. Copy ${this.node} will run this if it takes over.` };
    }
  }

  _execLocal(cmd) {
    const r = this.exec(cmd);
    if (cmd.broadcast) {
      const now = this.now();
      this.recent.push({ seq: ++this.seq, key: inputKey(cmd), at: now, claimed: false });
      this._pruneRecent(now);
    }
    return r;
  }
  _pruneRecent(now) { while (this.recent.length && now - this.recent[0].at > this.s.recentKeepMs) this.recent.shift(); }

  // ---------- the poll (both roles poll the peer) ----------
  async poll() {
    if (this.standalone || this.polling) return;
    this.polling = true;
    const report = this.toReport.splice(0);
    const t0 = this.now();
    let resp = null;
    try {
      resp = await this.transport.sync({ station: this.station, node: this.node, rank: this.rank, term: this.term, role: this.role, looksTag: this.engine.looksTag, matched: report });
    } catch (e) {
      this.peer.ok = false; this.peer.error = e.message || String(e);
      this.toReport.unshift(...report);
    }
    this.polling = false;
    if (resp) this._onAnswer(resp, this.now() - t0);
    this.evaluate();
  }

  _onAnswer(resp, rtt) {
    const now = this.now();
    if (resp.station && resp.station !== this.station) {
      // A copy for another station answered (wrong --peer address). Treat it as no peer at all.
      Object.assign(this.peer, { ok: false, error: `The other copy runs the ${resp.station} station file, not ${this.station}. Check --peer.` });
      return;
    }
    Object.assign(this.peer, { node: resp.node, rank: resp.rank, role: resp.role, term: resp.term, ok: true, lastOk: now, rttMs: rtt, error: null });
    this.lastPeerOk = now;
    if (resp.rank === this.rank) this.peer.error = `Both copies are set as node ${this.node}; give them different --node letters.`;
    switch (this.role) {
      case 'leader':
        if (resp.role === 'leader') this._resolveTwoLeaders(resp);
        break;
      case 'syncing':
        if (resp.role === 'leader') { this._follow(resp); this._setRole('follower', `copied state from leader ${resp.node}`); }
        else if (resp.role === 'syncing' && this.rank < resp.rank) this._lead(`both copies starting; ${this.node} leads`, { restore: true });
        // peer following with no leader: it takes over itself
        break;
      case 'follower':
        if (resp.role === 'leader') { this._follow(resp); this._reconcile(resp.recent || [], now); this._forwardPending(now); }
        else if (resp.role === 'syncing') this._lead(`leader ${resp.node} restarted and is syncing`);
        else if (resp.role === 'follower' && this.rank < resp.rank) this._lead('both copies following');
        break;
    }
  }

  // Called every poll; time-based decisions.
  evaluate() {
    if (this.standalone) return;
    const now = this.now();
    if (this.role === 'syncing') {
      const quiet = this.lastPeerOk == null || now - this.lastPeerOk >= this.s.failoverMs;
      if (now - this.startedAt >= this.s.startupGraceMs && quiet) this._lead('peer not answering at startup', { restore: true });
    } else if (this.role === 'follower') {
      if (this.lastPeerOk == null || now - this.lastPeerOk >= this.s.failoverMs) {
        this._lead(`leader ${this.peer.node || ''} not answering for ${this.lastPeerOk == null ? '?' : now - this.lastPeerOk} ms`.replace('  ', ' '));
      }
    }
  }

  _follow(resp) {
    if (resp.term > this.term) this.term = resp.term;
    if (resp.snapshot) {
      const hadLooks = !!resp.snapshot.looks;
      this.engine.importState(resp.snapshot);
      if (hadLooks) this.engine.persist(this.engine.looks);
    }
  }

  _lead(reason, { restore = false } = {}) {
    this.term = Math.max(this.term, this.peer.term || 0) + 1;
    if (restore && this.persisted?.state) {
      this.engine.importState(this.persisted.state, { resumeFades: false });
      reason += ', restored its last saved look';
    }
    this._setRole('leader', reason);
    this._replayPending();
  }

  _replayPending() {
    const now = this.now();
    const list = this.pending.splice(0);
    for (const p of list) {
      const age = now - p.at;
      if (age > this.s.replayMaxAgeMs) { this._log('dropped', { input: p.key || p.cmd.op, ageMs: age, reason: 'too old to run after takeover' }); continue; }
      try { this._execLocal(p.cmd); this._log('replay', { input: p.key || p.cmd.op, ageMs: age }); }
      catch (e) { this._log('error', { source: 'replay', message: e.message }); }
    }
  }

  _resolveTwoLeaders(other) {
    const iWin = this.term > other.term || (this.term === other.term && this.rank < other.rank);
    if (!iWin) {
      this._setRole('syncing', `${other.node} is also leading (term ${other.term} vs ${this.term}); ${other.node} keeps the lead`);
    }
  }

  // follower: match our pending inputs against what the leader ran
  _reconcile(recent, now) {
    for (const r of recent) {
      if (this.matched.has(r.seq)) continue;
      const at = now - r.ageMs;
      const i = this.pending.findIndex(p => p.key === r.key && at >= p.at - this.s.matchWindowMs && at <= p.at + this.s.matchWindowMs);
      if (i >= 0) {
        this.pending.splice(i, 1);
        this.matched.add(r.seq);
        this.toReport.push(r.seq);
      }
    }
    if (this.matched.size > 500) this.matched = new Set([...this.matched].slice(-200));
  }

  _forwardPending(now) {
    for (const p of this.pending) {
      if (p.forwarding) continue;
      if (p.key && now - p.at < this.s.forwardAfterMs) continue;
      p.forwarding = true;
      this.transport.apply({ station: this.station, from: this.node, cmd: p.cmd, dedupeKey: p.key, ageMs: now - p.at })
        .then(r => {
          if (r && r.notLeader) { p.forwarding = false; return; }
          const i = this.pending.indexOf(p); if (i >= 0) this.pending.splice(i, 1);
          if (!r?.deduped) this._log('forwarded', { input: p.key || p.cmd.op, ageMs: now - p.at });
        })
        .catch(() => { p.forwarding = false; });
    }
  }

  // ---------- handlers for the peer's requests ----------
  handleSync(body) {
    const now = this.now();
    if (body.station && body.station !== this.station) return { station: this.station, node: this.node, rank: this.rank, wrongStation: true };
    this.peer.lastSeen = now;
    if (body.node) Object.assign(this.peer, { node: body.node, rank: body.rank });
    if (this.role === 'leader') {
      for (const seq of body.matched || []) { const r = this.recent.find(x => x.seq === seq); if (r) r.claimed = true; }
      if (body.role === 'leader') this._resolveTwoLeaders(body);
    }
    const out = { station: this.station, node: this.node, rank: this.rank, term: this.term, role: this.role };
    if (this.role === 'leader') {
      this._pruneRecent(now);
      out.snapshot = this.engine.exportState({ withLooks: body.looksTag !== this.engine.looksTag });
      out.recent = this.recent.map(r => ({ seq: r.seq, key: r.key, ageMs: now - r.at }));
    }
    return out;
  }

  handleApply(body) {
    if (body.station && body.station !== this.station) return { ok: false, message: `Wrong station: this copy runs ${this.station}` };
    if (this.role !== 'leader') return { ok: false, notLeader: true, role: this.role };
    const cmd = body.cmd || {};
    if (body.dedupeKey) {
      const now = this.now();
      const r = this.recent.find(x => !x.claimed && x.key === body.dedupeKey && x.at >= now - this.s.dedupeMs);
      if (r) { r.claimed = true; return { ok: true, deduped: true }; }
    }
    return this._execLocal(cmd);
  }

  handlePromote(body) {
    if (body.station && body.station !== this.station) return { ok: false, message: `Wrong station: this copy runs ${this.station}` };
    if (body.snapshot) {
      this.engine.importState(body.snapshot);
      if (body.snapshot.looks) this.engine.persist(this.engine.looks);
    }
    this.term = Math.max(this.term, body.term || 0);
    this.pending = [];
    this._setRole('leader', `handed over by ${body.from || 'peer'}`);
    return { ok: true, node: this.node, term: this.term };
  }

  // Hand the lead to the peer on purpose (e.g. before maintenance on this copy).
  async handover(by = 'api') {
    if (this.role !== 'leader') return { ok: false, message: `Copy ${this.node} is not leading.` };
    if (this.standalone) return { ok: false, message: 'No peer configured.' };
    if (!this.peer.ok) return { ok: false, message: 'The other copy is not answering.' };
    const term = this.term + 1;
    const r = await this.transport.promote({ station: this.station, from: this.node, term, snapshot: this.engine.exportState({ withLooks: true }) });
    if (!r?.ok) return { ok: false, message: 'The other copy refused the handover.' };
    this.term = term;
    this._setRole('follower', `handed over to ${this.peer.node} by ${by}`);
    this.lastPeerOk = this.now();
    return { ok: true, leader: this.peer.node, term };
  }

  status() {
    const now = this.now();
    return {
      node: this.node, role: this.role, term: this.term, standalone: this.standalone, takeovers: this.takeovers,
      pending: this.pending.length,
      peer: this.standalone ? null : {
        node: this.peer.node, role: this.peer.role, term: this.peer.term, ok: this.peer.ok,
        lastOkMsAgo: this.peer.lastOk == null ? null : now - this.peer.lastOk, rttMs: this.peer.rttMs, error: this.peer.error,
      },
    };
  }
}
