/**
 * inspect.mjs — looking at queues without reading them: status, inventory, ledger, list.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadPresence } from '../core/presence-presence.mjs';
import { ownerRoles } from '../core/rules-read.mjs';
import { parseTs } from '../base/env.mjs';
import { loadTasks } from '../core/tasks-store.mjs';
import { SHARD_RE, assertRole, assertSubscriber, listShards, readCursor, resolveQueueRoot, roleFileRe, subscriberDirs, subscriberRoles } from './files.mjs';
import { marksFor, readMarks, readPosition } from './marks.mjs';
import { ackedAt, ackedBlocks, blocksIn } from './blocks.mjs';
import { cursorStalls } from './drain.mjs';
import { ownerClassOf, ownerPolicy } from './policy.mjs';
import { getUnacked, peekQueueDepth } from './ack.mjs';
import { readBytes, readDir, readText } from '../base/fs.mjs';

/**
 * Every role's queue depth in one call, cross-referenced with presence
 * (core.mjs's fleet registry) so a brief can show "N queued for role X, agent
 * last-seen T" — visibility into delivery without screen-scraping to check who
 * is even listening. Roles are discovered from queue FILENAMES: a role only
 * shows up once something has been sent to it at least once. Rows with nothing
 * pending are dropped, whoever is present — this augments hub_brief's recent-
 * attention view, not a permanent roster (that's hub_presence). A broadcast role,
 * whose depth is per reader, is listed while somebody of it is present.
 *
 * @param {{ root?: string }} options
 * @returns {Array<{ role: string, pending: number, oldestWaiting: string|null, lastSeen: string|null }>}
 */
/**
 * How recently each transport last moved this hub's queues.
 *
 * The queue *depth* answers "how much is pending". It cannot answer "is
 * replication converging", and the two look identical from the outside: a quiet
 * queue and a stopped transport both read as silence. On 2026-08-27 three agents
 * on two machines spent real time on exactly that ambiguity — one of them read
 * silence as "nothing to report" three separate times, and once it was not
 * silence at all but a stalled counterpart.
 *
 * Two transports run concurrently on the same directory (see
 * docs/interop.md -> Transport), and each leaves an observable artefact:
 *
 *   git mesh-sync   the last commit touching queues/ in the hub repo
 *   Matrix bridge   the mtime of <hub>/.mxstate/<file>.offset, which the bridge
 *                   rewrites every time it ingests that queue
 *
 * Neither is authoritative about the other, so both are reported, and a
 * transport that leaves no artefact is reported as unknown rather than as
 * healthy. Pure filesystem/git reads — no network, no assumption that either
 * transport is configured.
 */
export function transportHealth({ root } = {}) {
  const r = root ?? resolveQueueRoot();
  const out = { git: { lastSync: null, ageSec: null }, bridge: { lastIngest: null, ageSec: null, queues: 0 } };
  const now = Date.now();

  // git mesh-sync: the newest commit that touched queues/.
  try {
    // Bounded on purpose: this runs inside a hub_brief request, and a git lock
    // held by a concurrent mesh-sync would otherwise hang the call forever.
    // A missed reading degrades to "unknown", which is the honest answer anyway.
    const iso = execFileSync('git', ['-C', r, 'log', '-1', '--format=%cI', '--', 'queues/'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    if (iso) {
      out.git.lastSync = iso;
      out.git.ageSec = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
    }
  } catch {}

  // the Matrix hubd bridge: newest .mxstate offset mtime.
  const mx = path.join(r, '.mxstate');
  const files = readDir(mx).filter(f => f.endsWith('.offset'));
  out.bridge.queues = files.length;
  let newest = 0;
  for (const f of files) {
    const m = fs.statSync(path.join(mx, f)).mtimeMs;
    if (m > newest) newest = m;
  }
  if (newest) {
    out.bridge.lastIngest = new Date(newest).toISOString();
    out.bridge.ageSec = Math.max(0, Math.round((now - newest) / 1000));
  }

  return out;
}

export function queueSummaryForBrief({ root } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const shards = listShards(qdir);
  if (!shards.length) return [];
  const roles = new Set(shards.map(s => s.role));

  let presence = [];
  try { presence = loadPresence(); } catch {}
  const owners = new Set(ownerRoles());
  const fanoutRoles = new Set(subscriberRoles(r));

  // Which roles were ever consumed at all — the difference between "N waiting for someone who
  // is away" and "N waiting for someone who has never existed". Both used to print identically.
  const everRead = new Set(shards.filter(s => fileEverRead(r, s.file)).map(s => s.role));

  return [...roles].sort().map(role => {
    // A declared broadcast role is consumed through PER-READER cursors
    // (.qstate/<subscriber>/) — nothing ever advances the shared cursor peekQueueDepth
    // reads, so a byte count from it is a phantom backlog that only grows. Per-reader
    // depth is not one number; report the role as fanout instead of a wrong count.
    const fanout = fanoutRoles.has(role);
    const { pending, oldestWaiting } = fanout ? { pending: null, oldestWaiting: null } : peekQueueDepth(role, { root: r });
    const forRole = presence.filter(p => p.role === role).sort((a, b) => (a.last_seen < b.last_seen ? 1 : -1));
    const ageDays = oldestWaiting ? Math.floor((Date.now() - parseTs(oldestWaiting).getTime()) / 86400000) : null;
    return { role, fanout, pending, oldestWaiting, lastSeen: forRole[0] ? forRole[0].last_seen : null,
      isButton: owners.has(role), ageDays, neverRead: !everRead.has(role) && !owners.has(role) };
    // a role with nothing waiting is not a queue line; a broadcast role has no one count, so it stays
  }).filter(s => (s.fanout ? s.lastSeen : s.pending > 0));
}

/* ── Queue lifecycle ──
 * A queue file is born on the first send to a role and never dies. In this hub that left 43
 * files against ONE live cursor: 42 roles nobody had ever listened on — mostly one-off
 * experiments (revtest, difftest, teamtest, ...) — still counted as pending work by
 * hub_brief and read as fleet load by anyone glancing at it. Backlog addressed to a consumer
 * that never existed is not backlog, and a number that only ever grows teaches its reader to
 * ignore the number.
 *
 * "Never read" is the discriminator, not age. A cursor under .qstate, or a read mark from any
 * node, means somebody really did consume this file through hub_queue_wait. Two things
 * deliberately do NOT count as reading:
 * a tap (.qstate/__watchall__/) — an orchestrator watching the fleet was never that role's
 * consumer — and a HUMAN owner role, whose queue is read as a file by a person, so a missing
 * cursor there is normal rather than evidence of a ghost.
 *
 * Nothing is deleted. A ghost is MOVED to queues/archive/, so every message stays readable and
 * the move is one reviewable rename in the mesh's git history instead of a silent loss. */
/** Has THIS node ever consumed this role — any of its per-host files. The discriminator between
 *  "a backlog" and "the only view a machine that does not run the role can have". */
export function everConsumedHere(role, { root } = {}) {
  const r = root ?? resolveQueueRoot();
  const re = roleFileRe(role);
  let files = [];
  files = readDir(path.join(r, 'queues')).filter(f => re.test(f));
  return files.some(f => queueCursorSeen(r, f));
}

export function queueCursorSeen(root, file) {
  const st = path.join(root, '.qstate');
  if (fs.existsSync(path.join(st, `${file}.offset`))) return true;
  // subscriberDirs skips the tap root (a tap is not a consumer) and the archive.
  return subscriberDirs(st).some(d => fs.existsSync(path.join(st, d, `${file}.offset`)));
}

/** Has ANY node read this file as its role's reader: a cursor here, or a read mark from anywhere.
 *  queueCursorSeen is the same question asked of this node alone. */
export function fileEverRead(root, file) {
  if (queueCursorSeen(root, file)) return true;
  const sh = SHARD_RE.exec(file);
  if (!sh) return false;
  return readMarks(path.join(root, 'queues'), sh[1])
    .some(m => (m.files[file] && m.files[file].mark) || Object.values(m.subs).some(s => s && s[file] && s[file].mark));
}

/** The nodes whose reader has a read mark for any of this role's files, newest first. */
export function whereRead(role, { root } = {}) {
  const r = root ?? resolveQueueRoot();
  const latest = new Map();
  for (const m of readMarks(path.join(r, 'queues'), role)) {
    for (const e of [...Object.values(m.files), ...Object.values(m.subs).flatMap(s => Object.values(s || {}))]) {
      if (e && e.mark && (!latest.has(m.node) || (e.at || '') > latest.get(m.node))) latest.set(m.node, e.at || '');
    }
  }
  return [...latest].sort((a, b) => (a[1] < b[1] ? 1 : -1)).map(([node, at]) => ({ node, at: at || null }));
}

/**
 * Every queue file with what decides its fate: was it ever consumed, is anyone present for
 * its role, how old is its newest message. Pure read — never moves or writes anything.
 *
 * @param {{ root?: string, days?: number }} options
 * @returns {Array<{file, role, node, bytes, messages, newest, ageDays, read, lastSeen, isOwner, ghost}>}
 */
export function queueInventory({ root, days = 30 } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const shards = listShards(qdir);
  if (!shards.length) return [];
  let presence = [];
  try { presence = loadPresence(); } catch {}
  const owners = new Set(ownerRoles());
  const nowMs = Date.now();

  return shards.map(({ file: f, role, node }) => {
    const full = path.join(qdir, f);
    let text = '', bytes = 0, mtimeMs = nowMs;
    text = readText(full) ?? '';
    try { const st = fs.statSync(full); bytes = st.size; mtimeMs = st.mtimeMs; } catch {}
    const heads = text.match(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from /gm) || [];
    const stamps = heads.map(h => h.slice(3, 19));
    const newest = stamps.length ? stamps.reduce((x, y) => (x > y ? x : y)) : null;
    // An empty file (queueWait creates one for its own node before anything is sent) has no
    // message to date, so fall back to the file's own age — otherwise it is ageless and never
    // collectable, which is the wrong answer for the emptiest kind of ghost.
    const ageDays = Math.floor((nowMs - (newest ? parseTs(newest).getTime() : mtimeMs)) / 86400000);
    const lastSeen = presence.filter(p => p.role === role).map(p => p.last_seen).sort().pop() || null;
    const read = fileEverRead(r, f);
    const isOwner = owners.has(role);
    // A cursor this user cannot write stops delivery dead while every other number here looks
    // healthy — so it is measured where the numbers are read, not only where a wait would trip
    // over it (task maple-98).
    const stalled = cursorStalls(path.join(r, '.qstate'), [f]).map(s => s.code)[0] || null;
    const acked = ackedAt(text, f, ackedBlocks(r, role)).size;
    return { file: f, role, node, bytes, messages: heads.length, newest, ageDays, read, lastSeen, isOwner, ...(acked ? { acked } : {}),
      ...(stalled ? { stalled } : {}),
      ghost: !read && !lastSeen && !isOwner && ageDays >= days };
  });
}

/* Queue files that were trimmed or replaced outside hubd.
 *
 * A cursor whose recorded offset is past the file's current size is direct evidence: the file was
 * shorter than something had already read from it, which only happens if it lost content after
 * that read. No git, no heuristic, no false positives.
 *
 * The alternative — comparing the node in each filename against the authors of its commits — is a
 * better forensic tool than a monitor. It does find real cross-node writes (one file here carried
 * commits from three nodes), but it also flags renamed files, nodes that are not in the git mesh
 * at all (their files are committed by whichever node received them), hostname case, and history
 * that was already resolved. A monitor that cries about settled history is one a reader learns to
 * skip. So the cursor comparison is what doctor carries, and the author check stays a thing you
 * run by hand when doctor has already told you where to look.
 *
 * This is reported rather than prevented because the trimming is LEGITIMATE: the files had grown
 * past fifteen thousand lines and hubd has no operation for compacting them, so it happens with a
 * shell redirect. The watermark in drainFile keeps that from re-delivering everything; naming it
 * here is how the missing operation stops being invisible. */
export function outOfBandTrims({ root } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const stateDir = path.join(r, '.qstate');
  const out = [];
  const check = (subscriber, dir) => {
    let names = [];
    names = readDir(dir).filter(x => x.endsWith('.queue.md.offset'));
    for (const n of names) {
      const file = n.replace(/\.offset$/, '');
      let size = null;
      try { size = fs.statSync(path.join(qdir, file)).size; } catch { continue; }   // gone: that is gc's business
      const { off, mark } = readCursor(path.join(dir, n));
      if (off > size) out.push({ file, subscriber, cursor: off, size, lost: off - size, hasMark: !!mark });
    }
  };
  check(null, stateDir);
  for (const d of subscriberDirs(stateDir)) check(d, path.join(stateDir, d));
  return out.sort((a, b) => b.lost - a.lost);
}

/* Queues holding messages that nobody has taken, RIGHT NOW — not in thirty days.
 *
 * `ghost` above needs ageDays >= 30, which is the correct threshold for "archive this" and the
 * wrong one for "did anything happen". The case it misses is the one that costs work: a task is
 * dispatched to a role with no consumer running, `hub queue send` reports success, and the hub
 * looks busy while nothing is happening. On this hub two roles were sent work twice in one
 * afternoon and it sat there; the only thing that ever noticed was a third agent writing
 * "REPEATED ESCALATION" in prose, hours later. A send that cannot be delivered should not read
 * as a send that was.
 *
 * Scope, stated because it bounds the claim: "read" is mesh-wide (a cursor here or a read mark
 * from any node), but presence is node-local. So this answers "no node has ever read these, and
 * no agent for the role is running here". A reader on another node that runs a hubd from before
 * read marks leaves none, and is still invisible from this one; the caller has to say so rather
 * than let a reader assume the stronger claim. */
export function strandedQueues({ root, days = 30 } = {}) {
  return queueInventory({ root, days })
    .map(x => ({ ...x, messages: x.messages - (x.acked || 0) }))   // an acked message waits for nobody
    .filter(x => x.messages > 0 && !x.read && !x.lastSeen && !x.isOwner && !x.ghost)
    .sort((a, b) => b.messages - a.messages || (a.file < b.file ? -1 : 1));
}

/**
 * One host-agnostic ledger of a role's traffic: how much has been DELIVERED and how much is
 * still pending, aggregated across every per-host file.
 *
 * Why this exists: per-host files each look authoritative on their own. A reply that had
 * already been consumed elsewhere sat in `worker.<host>.queue.md`, and read with
 * plain `cat` from another host it looked like it had never been delivered — there was no view
 * that answered "delivered or pending?" without opening N files and knowing which cursor
 * belonged to which. Byte offsets are split on a Buffer, never on a JS string: a cursor counts
 * bytes, and slicing UTF-16 code units instead would miscount every non-ASCII message.
 *
 * "Delivered" is read through readPosition: this node's cursor or any node's read mark, whichever
 * got further. So the same mesh gives the same ledger on every node. `cursor` stays this node's
 * own, for forensics; `readBy` names the node whose mark set the position (null: this node).
 *
 * @param {{ root?: string, role?: string }} options
 */
export function queueLedger({ root, role } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const stateDir = path.join(r, '.qstate');
  const shards = listShards(qdir);
  const fanoutRoles = new Set(subscriberRoles(r));
  const owners = new Set(ownerRoles());
  const HEAD = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from /gm;
  const countHeads = (s) => (s.match(HEAD) || []).length;
  const localSubs = subscriberDirs(stateDir);
  const marksByRole = new Map();
  const closedByRole = new Map();

  const byRole = new Map();
  for (const { file: f, role: rl, node } of shards) {
    if (role && rl !== role) continue;
    if (!marksByRole.has(rl)) marksByRole.set(rl, readMarks(qdir, rl));
    const marks = marksByRole.get(rl);
    const full = path.join(qdir, f);
    const buf = readBytes(full) ?? Buffer.alloc(0);
    const offFile = path.join(stateDir, `${f}.offset`);
    const cursor = fs.existsSync(offFile) ? Math.min(Math.max(0, readCursor(offFile).off), buf.length) : null;
    const pos = readPosition(full, buf.length, cursor, marksFor(marks, f), buf);
    const total = countHeads(buf.toString('utf8'));
    const delivered = countHeads(buf.subarray(0, pos.off).toString('utf8'));
    if (!closedByRole.has(rl)) closedByRole.set(rl, ackedBlocks(r, rl));
    // past the position and acked already: neither delivered nor pending
    const acked = ackedAt(buf.subarray(pos.off).toString('utf8'), f, closedByRole.get(rl)).size;
    // Per-subscriber cursors (broadcast roles): each reader has its own position, so there is
    // no single "delivered" for the role — report the readers instead of averaging them into a
    // number that is true for nobody. A reader is one with a cursor here or a mark from anywhere.
    const subs = new Map();
    for (const d of localSubs) {
      const c = path.join(stateDir, d, `${f}.offset`);
      if (fs.existsSync(c)) subs.set(d, readCursor(c).off);
    }
    for (const m of marks) for (const s of Object.keys(m.subs)) if (m.subs[s] && m.subs[s][f] && !subs.has(s)) subs.set(s, null);
    const readers = [];
    for (const [s, local] of subs) {
      const p = readPosition(full, buf.length, local, marksFor(marks, f, s), buf);
      if (!p.seen) continue;
      readers.push({ subscriber: s, delivered: countHeads(buf.subarray(0, p.off).toString('utf8')), on: p.by || (local != null ? 'here' : null) });
    }
    if (!byRole.has(rl)) byRole.set(rl, { role: rl, fanout: fanoutRoles.has(rl), isButton: owners.has(rl), total: 0, delivered: 0, pending: 0, files: [], readers: [] });
    const agg = byRole.get(rl);
    agg.total += total; agg.delivered += delivered; agg.pending += total - delivered - acked;
    if (acked) agg.ackedUnread = (agg.ackedUnread || 0) + acked;
    agg.files.push({ file: f, node, total, delivered, pending: total - delivered - acked, bytes: buf.length, ...(acked ? { ackedUnread: acked } : {}),
      cursor, readTo: pos.seen ? pos.off : null, readBy: pos.by, readAt: pos.at });
    for (const rd of readers) {
      const found = agg.readers.find(x => x.subscriber === rd.subscriber);
      if (!found) { agg.readers.push({ subscriber: rd.subscriber, delivered: rd.delivered, on: rd.on ? [rd.on] : [] }); continue; }
      found.delivered += rd.delivered;
      if (rd.on && !found.on.includes(rd.on)) found.on.push(rd.on);
    }
  }
  /* A broadcast role has no shared cursor: every reader keeps its own, and nothing ever advances
   * the one this ledger read. Reporting its arithmetic as "delivered / pending" produced a number
   * that is true for nobody and only ever grows — and it was quoted as evidence of a delivery
   * failure that was happening somewhere else entirely (task maple-98: "kestrel, 26896 bytes
   * pending" for a head that was working all day). So say who the readers are and how far each one
   * is behind, and refuse to print a single number that cannot exist. */
  for (const agg of byRole.values()) {
    if (!agg.fanout) continue;
    agg.sharedCursorPending = agg.pending;      // kept for forensics, never the headline
    agg.delivered = null; agg.pending = null;
    for (const rd of agg.readers) rd.behind = agg.total - rd.delivered;
    agg.readers.sort((a, b) => b.behind - a.behind);
  }
  /* Read is not handled. A reader marks a block delivered when it hands it over, and acks it when
   * the turn that took it is done; a role whose runner never acks shows every block it ever got as
   * unhandled, which is its history, not a backlog, and says so apart. */
  for (const x of byRole.values()) {
    let u = { total: 0, acked: 0 };
    try { u = getUnacked(x.role, { root: r }); } catch {}
    x.unhandled = u.total;
    x.acked = u.acked;
    x.everAcked = u.acked > 0;
    // the ids themselves, newest first: what to ack, or what was lost, without opening the files
    x.unackedIds = (u.blocks || []).slice().sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)).map(b => b.id);
    if (u.deferred?.length) x.deferred = u.deferred;   // put off to a time: neither handed out nor unhandled until then
  }
  return { roles: [...byRole.values()].sort((a, b) => (a.role < b.role ? -1 : 1)) };
}

/* ── A queue looked at, not read ──
 *
 * `hub queue wait` hands blocks out and moves the reader on; `hub queue status` only counts them.
 * A reader that must only look (an inbox view, a check whether a decision came) had neither, so it
 * parsed the files itself and kept a read mark of its own beside the hub's, and the two told
 * different stories about one file: "431 pending, nobody has read this file". This lists the
 * blocks of one or more roles as data and writes nothing: no cursor, no mark, no ack, no waiter.
 * Each block says whether it lies past its file's read position, the one `hub queue status`
 * counts: this node's cursor or the furthest read mark of any node. A broadcast role has one per
 * reader, so `as` names the reader; without it a broadcast block's `pending` is null. A block
 * found whole in more than one file (a union merge can leave copies) is listed once, with every
 * file it is in. Oldest first; `last` keeps the newest N. */
export function queueList(roles, { root, sinceMs = 0, pendingOnly = false, as = null, last = 0 } = {}) {
  const want = new Set([].concat(roles).map(assertRole));
  assertSubscriber(as);
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const stateDir = as ? path.join(r, '.qstate', as) : path.join(r, '.qstate');
  const fanout = new Set(subscriberRoles(r));
  const marksByRole = new Map(), closedByRole = new Map();
  const out = [], byText = new Map(), owner = ownerPolicy();
  for (const { file: f, role: rl, node } of listShards(qdir).sort((a, b) => (a.file < b.file ? -1 : 1))) {
    if (!want.has(rl)) continue;
    const full = path.join(qdir, f);
    const buf = readBytes(full);
    if (buf === null) continue;
    const text = buf.toString('utf8');
    let readChars = null;
    if (!fanout.has(rl) || as) {
      if (!marksByRole.has(rl)) marksByRole.set(rl, readMarks(qdir, rl));
      const offFile = path.join(fanout.has(rl) ? stateDir : path.join(r, '.qstate'), `${f}.offset`);
      const cursor = fs.existsSync(offFile) ? Math.min(Math.max(0, readCursor(offFile).off), buf.length) : null;
      const pos = readPosition(full, buf.length, cursor, marksFor(marksByRole.get(rl), f, fanout.has(rl) ? as : null), buf);
      readChars = buf.subarray(0, pos.off).toString('utf8').length;
    }
    if (!closedByRole.has(rl)) closedByRole.set(rl, ackedBlocks(r, rl));
    for (const b of blocksIn(text)) {
      if (sinceMs && !(parseTs(b.ts).getTime() >= sinceMs)) continue;
      const acked = readChars != null && b.at >= readChars && closedByRole.get(rl)(f, b.id);
      const pending = readChars == null ? null : b.at >= readChars && !acked;
      const nl = text.indexOf('\n', b.at);
      const whole = `${rl}\n${text.slice(b.at, nl === -1 ? undefined : nl)}\n${b.body.trim()}`;
      const seen = byText.get(whole);
      // a copy still past its file's position is still handed out: the block is pending if any copy is
      if (seen) { seen.files.push(f); if (pending === true || seen.pending === null) seen.pending = pending; continue; }
      const x = { role: rl, node, files: [f], ts: b.ts, from: b.from, id: b.id, task: b.task, pending, text: b.body.trim() };
      if (acked) x.acked = true;   // acked before any reader came to it
      const cls = owner.roles.includes(rl) ? ownerClassOf(b.body, owner.classes) : null;
      if (cls) x.ownerClass = cls;
      byText.set(whole, x);
      out.push(x);
    }
  }
  out.sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : 0));
  markStale(out);
  const kept = pendingOnly ? out.filter(x => x.pending === true && !x.supersededBy && !x.closed) : out;
  return last > 0 ? kept.slice(-last) : kept;
}

/* Blocks nobody has to act on any more, though no reader moved past them (queueList). The owner's
 * queue is read by looking, never by a cursor, so everything in it stayed "pending" forever: 64
 * blocks from 02.12 on, one request of a head (task 477) seven times, and the one live line among
 * them was hard to find. Two facts the hub already holds retire a block without anybody acking it:
 *  - closed: every task the block names is closed — the same rule delivery applies (withholdClosed);
 *  - supersededBy: in an OWNER's queue, a later block of the same sender about the same task. A
 *    sender repeats a request to the owner when it is still open, so the newest one is the request.
 *    Only owner queues: to a worker a later block about the same task is often an amendment that
 *    does not repeat the order, and hiding the order would lose it. Mutates `out`. */
function markStale(out) {
  let tasks = null;
  tasks = new Map(loadTasks().tasks.map(t => [String(t.id), t]));
  let owners = new Set();
  owners = new Set(ownerPolicy().roles);
  const latest = new Map();
  for (const b of out) {
    const refs = b.task ? [String(b.task)] : [];
    if (tasks && refs.length && refs.every(r => tasks.has(r) && tasks.get(r).status !== 'open')) b.closed = true;
    if (owners.has(b.role) && b.task && b.from) latest.set(`${b.role}\n${b.from}\n${b.task}`, b);
  }
  for (const b of out) {
    if (!owners.has(b.role) || !b.task || !b.from) continue;
    const l = latest.get(`${b.role}\n${b.from}\n${b.task}`);
    if (l && l !== b) b.supersededBy = l.id;
  }
}
