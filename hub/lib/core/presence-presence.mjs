/**\n * presence-presence.mjs — who is here: heartbeats, presence records and their snapshots, the live nodes of the mesh.\n */
import fs from 'node:fs';
import path from 'node:path';
import { HUB, JOURNAL_NODE, PRESENCE, READ_ONLY, VERSION, now, parseTs, slugify } from '../base/env.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { atomicWrite, readJson } from '../base/fs.mjs';
import { sh } from '../base/git.mjs';
import { roleOffState, roleRegistry } from './rules-read.mjs';
import { resolveContext, underRoot } from './claims-store.mjs';
import { journalNodeOf, lastWriteByNode, taskEventNodeOf } from './journal-read.mjs';

/* ── Presence (task #191) ──
 * The orchestrator only ever SEES screen-scraped agents (watch.py tails ssh
 * hardcopy); an MCP/headless agent like this one is invisible until it tells
 * someone. hub_heartbeat/hub_presence are a fleet registry built the same way
 * claims are: one small JSON record per identity, freshness computed at READ
 * time from a stored ttlMin (see activeClaims above), not a push/pull daemon.
 * One file per AGENT (not per node) — presence/<agent>.json, last write wins;
 * a given agent identity has one live writer in practice (itself), same
 * assumption cardPath/resourcePath already make for their own atomicWrite.
 * Gitignored (ensureProtocol) and never mesh-synced: liveness is meaningful
 * for minutes, not the durable append-only history journal/tasks are — and
 * mesh-sync.sh's plain `git add -A` would otherwise turn every heartbeat
 * across the whole mesh into churned, pushed git history.
 *
 * That last decision is right and it had a cost nobody had accounted for: read from another node,
 * this registry describes a different machine and says nothing about it. See writePresenceSnapshot
 * below for the 92 hours that cost, and for the one file per node that fixes it without syncing
 * the directory. The `presence/` gitignore entry carries a trailing slash, which matches only the
 * DIRECTORY — `presence.<node>.json` sits beside it and does travel.
 */
export function presencePath(agent) { return path.join(PRESENCE, slugify(agent) + '.json'); }
export function readPresenceRecord(agent) { return readJson(presencePath(agent)); }
export function loadPresence() {
  let files;
  try { files = fs.readdirSync(PRESENCE).filter(f => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) { const r = readJson(path.join(PRESENCE, f)); if (r) out.push(r); }
  return out;
}
export function presenceAlive(rec, nowMs = Date.now()) {
  const ttl = rec.ttlMin ?? 15;
  if (ttl === 0) return false;
  return nowMs < parseTs(rec.last_seen).getTime() + ttl * 60000;
}

/* ── One node's registry, published to the mesh ──
 *
 * The incident, measured across three nodes: the same role read as 383 minutes since heartbeat on
 * fir and 8469 minutes — 5.9 days — on pine. Nothing was stale and nothing had diverged.
 * `presence/` is node-local by design (see above), the roles run on fir, the orchestrators run
 * on pine, so the orchestrator was reading pine's registry as if it were the fleet's. It
 * escalated "worker is dead, cannot dispatch" four times while the worker was working: **92 hours**
 * lost to a number that could not mean what it looked like.
 *
 * Syncing `presence/` itself is still wrong for the reason the comment above gives — a file per
 * agent, rewritten every few seconds, would turn every heartbeat in the fleet into pushed git
 * history. So each node publishes ONE snapshot of its own registry instead: `presence.<node>.json`,
 * a single small file, written at most once per PRESENCE_SNAPSHOT_MS.
 *
 * Two properties make this safe in the mesh where syncing the directory was not:
 *
 *   - A node only ever writes the file bearing its OWN name, exactly like `journal.<node>.jsonl`
 *     and `tasks.<node>.events.jsonl`. Two nodes never touch one file, so there is nothing for a
 *     merge to resolve — no union rule needed, no conflict possible. JOURNAL_NODE is already
 *     lowercased and sanitised at the top of this file, so two nodes cannot mint names that differ
 *     only in case either: that collision is what took one node out of this mesh for 246 commits.
 *
 *   - The throttle is deliberately SHORTER than the shortest ttlMin in use (15 minutes by
 *     default). If it were longer, a live agent could read as expired from another node — the same
 *     lie in a new place. Five minutes leaves 3x headroom and cuts the write rate to one small
 *     file per node per five minutes, whatever the heartbeat rate.
 */
export const PRESENCE_SNAPSHOT_MS = Math.max(1000, parseInt(process.env.HUBD_PRESENCE_SNAPSHOT_MS || '', 10) || 300000);
export function presenceSnapshotPath(node = JOURNAL_NODE) { return path.join(HUB, 'presence.' + node + '.json'); }

/** Publish this node's registry. Throttled by the file's own mtime — no extra state to keep in
 *  sync with, and it survives a process restart, which a counter in memory would not. */
export function writePresenceSnapshot({ force = false } = {}) {
  const f = presenceSnapshotPath();
  if (!force) {
    try {
      if (Date.now() - fs.statSync(f).mtimeMs < PRESENCE_SNAPSHOT_MS) return null;
    } catch {}   // no snapshot yet — write the first one
  }
  try { atomicWrite(f, { node: JOURNAL_NODE, written: now(), v: VERSION, agents: loadPresence() }); }
  catch { return null; }
  return f;
}

/** Any MCP tool call refreshes the snapshot too, on the same throttle. It was written on heartbeat
 *  only, and a node whose sessions never heartbeat — people at a terminal, not agents in a loop —
 *  kept the one it wrote weeks before: read from every other node, a machine silent for 24 days
 *  while it wrote to the mesh every minute. Its age now says when hubd last ran there; whether an
 *  agent is alive is still each row's own last_seen. A hub that has never published one is left
 *  alone, so no file appears in a hub with no mesh to carry it. */
export function refreshPresenceSnapshot() {
  if (READ_ONLY || !fs.existsSync(presenceSnapshotPath())) return null;
  return writePresenceSnapshot();
}

/** Every OTHER node's published snapshot. Ours is skipped: the live directory is fresher than any
 *  snapshot of it, and reading both would list this node's agents twice. */
export function presenceSnapshots() {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(HUB).filter(f => /^presence\..+\.json$/.test(f)); } catch { return out; }
  for (const f of files) {
    const node = f.slice('presence.'.length, -'.json'.length);
    if (node === JOURNAL_NODE) continue;
    try {
      const o = JSON.parse(fs.readFileSync(path.join(HUB, f), 'utf8')) || {};
      out.push({ node, written: o.written || null, v: o.v || null, agents: Array.isArray(o.agents) ? o.agents : [] });
    } catch { out.push({ node, written: null, v: null, agents: [], unreadable: true }); }
  }
  return out.sort((a, b) => (a.node < b.node ? -1 : 1));
}

/* ── Who may move a queue file ──
 *
 * A shard <role>.<node>.queue.md has ONE writer: the node in its name (a sender appends to its own
 * node's shard, and a waiting loop creates its own node's empty one). Moving it from anywhere else
 * races that writer, and the owner is left with a modify/delete conflict that stops its sync until
 * a person resolves it — reproduced on two clones. So a node moves its own shards, and two kinds
 * that have no writer left: a shard of a node that no longer writes to the mesh (no presence
 * snapshot and no mesh commit for `days`), and a file with no node in its name (written before
 * per-node files existed; nothing writes one now). Two nodes moving the same writerless file at
 * once make the same change, which merges cleanly. An empty file is never moved: it is what a
 * waiting loop creates for itself and the likeliest to be written again. */
export const nodeKey = (n) => String(n || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
/** The newest 'YYYY-MM-DD HH:MM' that `re` (global, stamp in group 1) finds in the tail of `file`,
 *  in ms; null when there is none. The content, not the mtime: a git checkout or pull stamps every
 *  file it writes with the time of the pull, which would make a year-old file look written today. */
export function newestStampMs(file, re, size) {
  try {
    if (size == null) size = fs.statSync(file).size;
    if (!size) return null;
    const fd = fs.openSync(file, 'r');
    try {
      // the tail first; the whole file only when one entry is longer than the tail
      for (const n of [Math.min(size, 65536), Math.min(size, 16 * 1048576)]) {
        const buf = Buffer.alloc(n);
        fs.readSync(fd, buf, 0, n, size - n);
        let best = null;
        for (const m of buf.toString('utf8').matchAll(re)) {
          const ms = parseTs(m[1]).getTime();
          if (Number.isFinite(ms) && (best == null || ms > best)) best = ms;
        }
        if (best != null || n === size) return best;
      }
      return null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
/** A queue message's header line: `## <stamp> · from <sender>`. */
export const QUEUE_BLOCK_RE = /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · from /gm;
const LOG_STAMP_RE = /"ts":"(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/g;
/** The nodes that still write to the mesh, or null when the hub is not a git mesh at all.
 *  A node counts by its presence snapshot, by the name its sync commits carry, and by its own
 *  files: the newest stamp in its journal, its task log or a queue shard of its name. The files
 *  are the part that does not depend on a name matching: mesh-sync commits under the hostname
 *  unless HUBD_NODE is set where it runs, so a node whose HUBD_NODE differs and whose presence
 *  snapshot had gone stale read as gone, and its shards were the ones gc offered to move. */
export function liveMeshNodes({ root = HUB, days = 30 } = {}) {
  const repo = [root, HUB].find(d => d && fs.existsSync(path.join(d, '.git')));
  if (!repo) return null;
  const live = new Set([JOURNAL_NODE]);
  const since = Date.now() - days * 86400000;
  for (const sn of presenceSnapshots()) { const ms = sn.written ? parseTs(sn.written).getTime() : NaN; if (ms >= since) live.add(nodeKey(sn.node)); }
  for (const n of sh(`git log --since="${Math.max(1, Math.floor(days))} days ago" --format=%cn`, repo).split('\n')) if (n.trim()) live.add(nodeKey(n.trim()));
  const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
  const recent = (f, re) => (newestStampMs(f, re) ?? -Infinity) >= since;
  for (const f of ls(HUB)) {
    const node = /^journal\..+\.jsonl$/.test(f) ? journalNodeOf(f) : /^tasks\..+\.events\.jsonl$/.test(f) ? taskEventNodeOf(f) : '';
    if (node && !live.has(nodeKey(node)) && recent(path.join(HUB, f), LOG_STAMP_RE)) live.add(nodeKey(node));
  }
  for (const f of ls(path.join(root, 'queues'))) {
    const m = /^[^.]+\.([^.]+)\.queue\.md$/.exec(f);
    if (m && !live.has(nodeKey(m[1])) && recent(path.join(root, 'queues', f), QUEUE_BLOCK_RE)) live.add(nodeKey(m[1]));
  }
  return live;
}
/** Why THIS node may not move a queue file (null: it may). `live` from liveMeshNodes; `how`, what
 *  only the writing node may do with it, and with which command. */
export function shardHold(node, messages, live, how = 'moves it (hub gc there)') {
  if (!messages) return 'holds no message';
  if (live == null || !node) return null;
  const k = nodeKey(node);
  if (k === JOURNAL_NODE || !live.has(k)) return null;
  return `a shard of node ${node}, which still writes to the mesh: only that node ${how}`;
}

/* ── What a loop is doing, as fields ──
 *
 * `status` is free text for a person. A supervisor that wants to know "is this worker idle, stuck,
 * or three hours into one turn" had only that text, and parsed it with patterns of the wording the
 * loop happened to use — change a word in the loop and the supervisor goes blind without an error.
 * These fields are the same facts in a shape nothing has to parse:
 *
 *   state         turn | waiting | exit (open vocabulary, lowercase)
 *   turn          number of the current or last turn
 *   turn_started  when the current turn began ("now" stamps the write time)
 *   empty_count   consecutive empty polls while waiting
 *   silent_count  consecutive restarts of a model that stopped producing output
 *   exit_reason   one line, with state=exit
 *
 * Each is optional and absent unless given: an old loop's record keeps its old shape.
 *
 * One more is kept by the hub itself: `state_since`, when the current state began. A loop's own
 * counters reset whenever the loop restarts, so "waiting for 55 minutes" read as "3 empty polls"
 * three times over and no supervisor ever saw the hour. The record outlives the loop, so the hub
 * carries the start of a state across heartbeats that repeat it, and restarts it on a change. A
 * turn's start is carried the same way while the turn number stays the same. */
export const HEARTBEAT_STATES_RE = /^[a-z][a-z_-]{0,19}$/;
export function heartbeatState(a = {}, prev = null) {
  const out = {};
  if (a.state != null && a.state !== '') {
    const s = String(a.state).toLowerCase();
    if (!HEARTBEAT_STATES_RE.test(s)) throw new Error(`state "${a.state}": a short lowercase word, e.g. turn | waiting | exit`);
    out.state = s;
  }
  const count = (k) => {
    if (a[k] == null || a[k] === '') return;
    const n = Number(a[k]);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${k} must be a non-negative integer, got "${a[k]}"`);
    out[k] = n;
  };
  count('turn'); count('empty_count'); count('silent_count');
  if (a.turn_started != null && a.turn_started !== '') {
    const v = String(a.turn_started);
    if (v === 'now') out.turn_started = now();
    else if (Number.isFinite(parseTs(v).getTime())) out.turn_started = v;
    else throw new Error(`turn_started "${v}": a timestamp (YYYY-MM-DD HH:MM, ISO) or "now"`);
  }
  if (a.exit_reason != null && a.exit_reason !== '') out.exit_reason = String(a.exit_reason).replace(/\s+/g, ' ').slice(0, 200);
  if (out.state) {
    // a new turn number is a new turn even with no wait between the two
    const same = !!prev && prev.state === out.state && (out.turn == null || prev.turn === out.turn);
    out.state_since = (same && prev.state_since) || now();
    if (out.state === 'turn' && !out.turn_started && same && prev.turn_started) out.turn_started = prev.turn_started;
  }
  return out;
}

export function runHeartbeat(a) {
  // Held to the author rule like every other write: presence keys one record per name, and a
  // placeholder name would merge every session that used it into one row.
  const agent = requireAuthor(a && a.agent, 'agent');
  /* Which hub this agent is actually writing to, resolved through symlinks.
   *
   * A fleet split does not announce itself: roles configured with a different hub path keep
   * heartbeating, keep reporting, keep closing tasks — into a directory nobody else reads. Seen
   * for a full day across five roles (tasks maple-88, -96), and the way it was finally
   * noticed was a human comparing directories by hand. A heartbeat that carries its own base
   * makes the split a line in `hub presence` instead: a record whose hub differs from the reader's
   * is either a second hub or a misrouted role, and both are worth knowing within the minute.
   * realpath, because /home/agent/.hubd and /srv/team/hub are routinely the same directory. */
  let hubReal = HUB;
  try { hubReal = fs.realpathSync(HUB); } catch {}
  const rec = {
    agent, role: a.role || null, status: a.status || null,
    task_id: (a.task_id ?? null), cwd: a.cwd || null,
    node: JOURNAL_NODE, hub: hubReal, last_seen: now(), ttlMin: a.ttlMin ?? 15,
    ...heartbeatState(a, readPresenceRecord(agent)),
  };
  fs.mkdirSync(PRESENCE, { recursive: true });
  atomicWrite(presencePath(agent), rec);
  const snapshot = writePresenceSnapshot();
  return { ok: true, agent, presence: presencePath(agent), ...(snapshot ? { snapshot } : {}) };
}

/**
 * The fleet as far as it can honestly be seen from here: this node's live registry, plus every
 * other node's published snapshot, each row saying WHICH node observed it.
 *
 * `coverage` is the part that matters and the part that was missing. A role nobody reports is
 * indistinguishable from a role that is dead, and that is precisely the confusion that cost 92
 * hours — so every mesh member (taken from who writes journals, which is how membership is
 * observable at all) is listed with the age of its snapshot, or with `snapshot: null` when it has
 * published none. "I cannot see fir" then reads differently from "fir's agents are gone",
 * which is the whole point.
 */
export function runPresence(a = {}) {
  const nowMs = Date.now();
  const ageMin = (ts) => {
    const ms = ts ? parseTs(ts).getTime() : NaN;
    return Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 60000)) : null;
  };
  const rows = loadPresence().map(rec => ({ ...rec, observedOn: JOURNAL_NODE, live: true }));
  const snaps = presenceSnapshots();
  for (const s of snaps) {
    for (const rec of s.agents) {
      rows.push({ ...rec, observedOn: s.node, live: false, reportedBy: s.node, snapshotWritten: s.written });
    }
  }
  /* One agent identity can appear on two nodes — it moved, or the name is reused. Keep the
   * freshest heartbeat and say where the others were, rather than picking silently: a name used
   * by two processes is itself worth seeing (the same call the version-skew report makes). */
  /* Each `alsoOn` entry carries its own heartbeat, not just a node name. A bare "+nodeB" beside a
   * role read as "this role also runs on nodeB": a head routed a step that only nodeB can run to a
   * role that lives elsewhere — the nodeB sighting was six days old, another one three months. */
  const sighting = (r) => ({ node: r.observedOn, last_seen: r.last_seen || null, minAgo: ageMin(r.last_seen) });
  const withAlso = (also, r, keep) => r.observedOn === keep
    ? (also || []) : [...(also || []).filter(x => x.node !== r.observedOn), sighting(r)];
  const best = new Map();
  for (const r of rows) {
    const cur = best.get(r.agent);
    if (!cur || String(cur.last_seen || '') < String(r.last_seen || '')) {
      best.set(r.agent, cur ? { ...r, alsoOn: withAlso(cur.alsoOn, cur, r.observedOn) } : r);
    } else {
      cur.alsoOn = withAlso(cur.alsoOn, r, cur.observedOn);
    }
  }
  for (const rec of best.values()) if (rec.alsoOn && !rec.alsoOn.length) delete rec.alsoOn;
  let hubReal = HUB;
  try { hubReal = fs.realpathSync(HUB); } catch {}
  // elsewhere = an agent ON THIS NODE heartbeats into a different hub directory than the one being
  // read: same machine, two hubs, which is the split itself. Compared only within this node on
  // purpose — every remote node legitimately has its own path, and flagging those would be noise
  // that teaches a reader to skip the line. Silent for pre-0.9.20 records, which carry no path.
  let list = [...best.values()].map(rec => ({ ...rec, alive: presenceAlive(rec, nowMs),
    ...(rec.hub && rec.node === JOURNAL_NODE && rec.hub !== hubReal ? { elsewhere: rec.hub } : {}) }));
  // a role switched off says so: "not seen for a while" would send a reader to wake it
  { let reg = null; try { reg = roleRegistry(); } catch {}
    if (reg && reg.size) list = list.map(r => { const off = roleOffState(r.role, reg) || roleOffState(r.agent, reg); return off ? { ...r, off } : r; }); }
  if (a.role) list = list.filter(r => r.role === a.role);
  if (a.aliveOnly) list = list.filter(r => r.alive);
  // "Who is here" — by working directory or by the project a cwd resolves to. Through the same
  // predicates runContext's presenceHere uses, so the two never name different people.
  if (a.cwd) list = list.filter(r => underRoot(r.cwd, a.cwd));
  if (a.project) { const slug = slugify(a.project); list = list.filter(r => r.cwd && resolveContext(r.cwd, { local: a.local !== false }).project === slug); }
  list.sort((x, y) => (x.last_seen < y.last_seen ? 1 : -1));   // freshest first

  /* Membership is not "ever wrote a journal" — that set never shrinks, and this hub's journals
   * still carry three retired node names (one of them the same machine under an old hostname).
   * Listing them as SILENT members would report six blind spots where there are two, and a
   * warning that cries about the past is one a reader learns to skip. A member is a node that has
   * written within memberDays; a retired one drops off on its own. */
  const memberDays = a.memberDays ?? 30;
  const cutoff = nowMs - memberDays * 86400000;
  // From the per-file journal index: writerVersions() read every journal line for this one fact,
  // and it was nearly all of what a hub_context cost.
  const members = new Set(Object.entries(lastWriteByNode())
    .filter(([node]) => node && node !== 'legacy' && node !== 'life')
    .filter(([, ts]) => { const ms = parseTs(ts).getTime(); return Number.isFinite(ms) && ms >= cutoff; })
    .map(([node]) => node));
  members.add(JOURNAL_NODE);
  // A node whose snapshot we are reading is a member whatever its journal says: without this, a
  // row could name an observedOn that coverage never mentions, which is the same unattributable
  // absence one level along.
  for (const s of snaps) members.add(s.node);
  const byNode = new Map(snaps.map(s => [s.node, s]));
  const coverage = [...members].sort().map(node => {
    if (node === JOURNAL_NODE) return { node, self: true, snapshot: 'live', agents: rows.filter(r => r.live).length };
    const s = byNode.get(node);
    if (!s) return { node, self: false, snapshot: null, agents: 0 };
    return { node, self: false, snapshot: s.written, snapshotAgeMin: ageMin(s.written),
      stale: (ageMin(s.written) ?? Infinity) > PRESENCE_SNAPSHOT_MS / 60000 * 3, agents: s.agents.length,
      ...(s.unreadable ? { unreadable: true } : {}) };
  });
  /* TWO different gaps, and the first version of this reported them as one — caught by running it
   * against the mesh rather than a fixture, which is the only place the difference shows.
   *
   * `blindTo` is a node that has published NOTHING: its agents are unobservable from here, and
   * that is the state the whole 92-hour incident consisted of.
   *
   * `laggingBehind` is a node whose registry IS here and was published a while ago. That is not
   * blindness and must not read as it. The rows from that node carry their own `last_seen` and are
   * judged by their own ttlMin, so nothing they say is any less true; what is missing is only
   * heartbeats made SINCE the snapshot. A node refreshes on heartbeat and on any MCP tool call,
   * and so has an old snapshot precisely because nothing ran on it — calling that a blind spot
   * would flag a quiet machine as an unseen one, and then the warning is back to meaning two
   * things at once. */
  const blind = coverage.filter(c => !c.self && c.snapshot === null).map(c => c.node);
  const lagging = coverage.filter(c => !c.self && c.snapshot !== null && c.stale)
    .map(c => ({ node: c.node, ageMin: c.snapshotAgeMin }));
  return {
    agents: list, coverage,
    ...(blind.length ? { blindTo: blind,
      note: 'no registry at all from ' + blind.join(', ') + ' — a role running there is invisible here, which is NOT the same as dead' } : {}),
    ...(lagging.length ? { laggingBehind: lagging,
      lagNote: lagging.map(l => l.node + ' published ' + l.ageMin + 'm ago').join(', ') +
        ' — the rows from there are as good as their own last_seen; only heartbeats made SINCE are missing' } : {}),
    generated: now(),
  };
}
