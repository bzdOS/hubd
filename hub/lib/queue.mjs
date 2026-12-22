/**
 * queue.mjs — Node.js port of queue/qsend.py and queue/qwait.py.
 * Zero external dependencies (Node stdlib only).
 *
 * On-disk format:
 *   queues/<role>.<node>.queue.md — PER-HOST append-only markdown blocks.
 *     Each machine appends only to its OWN file (like journal.<node>.jsonl and
 *     tasks.<node>.events.jsonl), so several machines syncing one hub never
 *     collide on a queue — no git merge conflict, so mesh-sync never aborts on
 *     queues, so cross-node delivery actually works. (The legacy shared file
 *     queues/<role>.queue.md is still READ for back-compat, never written.)
 *   .qstate/<file>.offset — byte offset of the last-read position, PER source
 *     file. Local to the node (.qstate/ is gitignored).
 *   queues/read/<role>.<node>.json — how far <role>'s reader on <node> got in
 *     each source file. Written by that node only, and mesh-synced, so every
 *     node counts what is read the same way (see "Read marks" below).
 *
 * Block format:
 *   \n## YYYY-MM-DD HH:MM · from <sender>\n<text>\n
 *
 * Why per-host: a single shared queues/<role>.queue.md is shared mutable state;
 * two offline nodes appending both edit the same file → git merge conflict →
 * mesh-sync aborts → the waiting node never sees the message. Per-host files are
 * conflict-free by construction (single writer each), and the byte offset stays
 * valid because each file only ever grows by clean append from one writer.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startToken } from './session.mjs';
import { segmentBytes } from './core.mjs';
import { HUB, JOURNAL_NODE, now, escRe, liveMeshNodes, shardHold, loadPresence, ownerRoles, parseTs, recordEnvObservation, clearEnvObservation, requireAuthor, shareMode, touchPresenceIfOwner, withLock, readJson, atomicWrite,
  assertProse, envLimit, loadTasks, loadClaims, activeClaims, eligibleOpen, byUrgency, taskTitle, taskClaimArea, runBrief, ownerWaiting, resolveTaskRef,
  roleRegistry, refuseOffRole, journalAppend, journalTail, nodeKey, rulesConfig, presenceAlive, setReportDelivery, setReportReplyAck, setReportOpenBlocks, sinceToMs, journalEntries, cardLogEntries, reflectLocalEntries } from './core.mjs';

// A directory is a hubd TEAM ROOT only if it holds a hub-DATA file that a plain
// code checkout never has. NOT `.git` (that is a code repo, not a hub) and NOT a
// bare `queues/` — a MISROUTED send creates exactly `queues/<role>.<node>.queue.md`
// and nothing else, so `queues/` is precisely the false-positive we must reject.
// (This is the bug that silently wrote a handoff into a source repo's queues/
// instead of the real hub, and the waiting node never saw it.)
const HUB_DATA_FILES = ['sections.json', 'tasks.json', 'claims.json', 'HUBD.md'];
function isHubRoot(d) {
  if (HUB_DATA_FILES.some(f => fs.existsSync(path.join(d, f)))) return true;
  try { return fs.readdirSync(d).some(f => /^journal.*\.jsonl$/.test(f)); }
  catch { return false; }
}

let _warnedFallback = false;

/**
 * Resolve the queue root directory, returning both the path and how it was found.
 *
 * Priority:
 *   1. HUBD_TEAM_DIR (or legacy HUBD_QUEUE_DIR) env var                         -> via "env"
 *   2. Walk UP from process.cwd() (max 8 levels): first dir that is a real hub
 *      (has hub DATA — sections/tasks/claims/HUBD/journal, NOT just .git|queues/) -> via "walk-up"
 *   3. Fall back to HUB (~/.hubd)                                                -> via "fallback"
 *
 * On fallback from inside a git repo (a likely misroute site) warn ONCE to stderr,
 * so a queue silently landing in ~/.hubd instead of the repo is visible.
 *
 * @returns {{ root: string, via: 'env' | 'walk-up' | 'fallback' }}
 */
export function resolveQueueRootInfo() {
  const env = process.env.HUBD_TEAM_DIR || process.env.HUBD_QUEUE_DIR;
  if (env) return { root: env, via: 'env' };

  let d = process.cwd();
  let sawRepo = false;
  for (let i = 0; i < 8; i++) {
    if (isHubRoot(d)) return { root: d, via: 'walk-up' };
    if (fs.existsSync(path.join(d, '.git'))) sawRepo = true;
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }

  if (sawRepo && !_warnedFallback) {
    _warnedFallback = true;
    process.stderr.write(
      `hubd: cwd is inside a git repo but no hub found above it — using ${HUB}. ` +
      `Set HUBD_TEAM_DIR to be explicit.\n`);
  }
  return { root: HUB, via: 'fallback' };
}

/**
 * Resolve the queue root directory.
 * @returns {string}
 */
export function resolveQueueRoot() {
  return resolveQueueRootInfo().root;
}

/* A role and a subscriber name become PATH COMPONENTS — queues/<role>.<node>.queue.md and
 * .qstate/<subscriber>/ — so they are checked before anything touches the disk. `hub_queue_send`
 * took the role verbatim, and "../../x" wrote x.<node>.queue.md two directories above the hub:
 * over the HTTP transport, a file anywhere the server user can write, from any tenant. Rejected
 * rather than sanitised, the same call secrets.mjs makes: a rewritten name delivers to a queue
 * nobody is waiting on. No dots in a role, because every reader splits <role>.<node> on the dot. */
const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const SUBSCRIBER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export function assertRole(role) {
  if (typeof role !== 'string' || !ROLE_RE.test(role)) {
    throw new Error(`invalid role ${JSON.stringify(role)}: letters, digits, "-" and "_" only, starting with a letter or digit ` +
      `(a role is part of a file name: queues/<role>.<node>.queue.md)`);
  }
  return role;
}
function assertSubscriber(sub) {
  if (sub == null || sub === '') return sub;
  if (typeof sub !== 'string' || !SUBSCRIBER_RE.test(sub)) {
    throw new Error(`invalid subscriber ${JSON.stringify(sub)}: letters, digits, ".", "-" and "_" only (it names a cursor directory)`);
  }
  return sub;
}

/** Every file that carries this role: <role>.queue.md (legacy) and <role>.<node>.queue.md. */
function roleFileRe(role) {
  const esc = escRe(role);
  return new RegExp(`^${esc}(\\.[^.]+)?\\.queue\\.md$`);
}

/* A queue file is <role>.<node>.queue.md, or <role>.queue.md from before per-node files (still
 * read, never written). A role holds no dot, so the split is exact. */
const SHARD_RE = /^(.+?)(?:\.([^.]+))?\.queue\.md$/;
/** Every queue file in `qdir` as {file, role, node}; [] when there is no such directory. */
export function listShards(qdir) {
  let names = [];
  try { names = fs.readdirSync(qdir); } catch {}
  const out = [];
  for (const file of names) { const m = SHARD_RE.exec(file); if (m) out.push({ file, role: m[1], node: m[2] || null }); }
  return out;
}

/** Move one queue file into queues/archive/ (a numbered name when that one is taken), its ack log
 *  beside it, and its shared cursor into .qstate/_archive/. Moved, never deleted: the mesh guard
 *  accepts a removed queue file only when an identical blob sits in an archive. Returns the
 *  archived path. */
export function archiveQueueFile(root, file) {
  const adir = path.join(root, 'queues', 'archive');
  fs.mkdirSync(adir, { recursive: true });
  let dest = path.join(adir, file);
  for (let n = 2; fs.existsSync(dest); n++) dest = path.join(adir, file.replace(/\.queue\.md$/, `.${n}.queue.md`));
  fs.renameSync(path.join(root, 'queues', file), dest);
  // The ack log goes with its queue: left behind, it would answer for the next file's id 1.
  const acks = acksPath(path.join(root, 'queues', file));
  if (fs.existsSync(acks) && !fs.existsSync(acksPath(dest))) fs.renameSync(acks, acksPath(dest));
  const cur = path.join(root, '.qstate', `${file}.offset`);
  if (fs.existsSync(cur)) {
    const cdir = path.join(root, '.qstate', '_archive');
    fs.mkdirSync(cdir, { recursive: true });
    fs.renameSync(cur, path.join(cdir, path.basename(dest) + '.offset'));
  }
  return dest;
}

/** The bytes of `file` from `off` to `size`, decoded — cursors are byte offsets, never string ones. */
/** The bytes [off, size) as text — only those actually read. `size` comes from an earlier stat, and
 *  the file can be replaced by a shorter one before the open (a sync checking out another version):
 *  the read then comes up short, and the end of an allocUnsafe buffer is whatever memory held
 *  before. A short read gives what was there, or null with `exact`, for a caller that moves a
 *  cursor to `size`. */
function readTail(file, off, size, { exact = false } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const want = Math.max(0, size - off);
    const buf = Buffer.allocUnsafe(want);
    let got = 0;
    while (got < want) {
      const n = fs.readSync(fd, buf, got, want - got, off + got);
      if (n === 0) break;
      got += n;
    }
    if (exact && got < want) return null;
    return buf.subarray(0, got).toString('utf8');
  } finally { fs.closeSync(fd); }
}

/* The subscriber namespaces under a .qstate dir: exactly the directory names a subscriber can have.
 * __watchall__ (the tap root) and _archive (retired namespaces) cannot match SUBSCRIBER_RE, which is
 * why they are named with a leading underscore — every reader skips them by construction. */
const NS_ARCHIVE = '_archive';
function subscriberDirs(stateDir) {
  try {
    return fs.readdirSync(stateDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && SUBSCRIBER_RE.test(d.name)).map(d => d.name);
  } catch { return []; }
}

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

/**
 * Roles whose queue fans out: every subscriber sees every message.
 *
 * The default stays a COMPETING-WORKER queue — one message to exactly one reader —
 * because that is what the queue has always been and what task dispatch relies on.
 * Fan-out cannot be inferred from the transport: giving each session its own cursor
 * whenever the caller happens to be a long-lived server would silently turn every
 * work queue into a broadcast, and two sessions would both do the same task and both
 * claim it. Which of the two a role is, is a property of the ROLE, declared once —
 * same shape and spirit as HUB/owner-roles.json.
 *
 * <queue-root>/subscriber-roles.json: ["architect", "cto"]
 */
export function subscriberRoles(root) {
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(root, 'subscriber-roles.json'), 'utf8'));
    return Array.isArray(arr) ? arr.filter(r => typeof r === 'string' && r) : [];
  } catch { return []; }
}

/* ONE node identity for the whole hub. This used to read the hostname directly while the journal
 * and the task log went through JOURNAL_NODE (which honours HUBD_NODE) — so on a host whose
 * identity had to be normalised by that variable, journal.<node>.jsonl said one thing and
 * <role>.<node>.queue.md said another, for the same machine. That is the ghost-employee bug from
 * the other side: a hostname change already invented a node nobody hired, and half the files
 * following an override while the other half ignore it is how one machine becomes two.
 *
 * Renaming the write target is safe: readers match <role>.<anything>.queue.md, so files written
 * under the old name are still read and no message is stranded — only new appends move. */
function nodeName() {
  return JOURNAL_NODE;
}

/* The queue file to write, given a role and a node — and never a SECOND spelling of one that
 * already exists.
 *
 * The rename above was safe for readers and still cost a node its whole mesh. Two spellings of
 * one host ("Pine" from the raw hostname, "pine" through JOURNAL_NODE) became two tracked
 * paths, and on a case-insensitive filesystem two paths differing only by case are one file for
 * two index entries: git can satisfy only one, `git add -A` stages nothing for the other, and
 * every merge that must write it refuses. One machine sat 228 commits outside its own mesh while
 * its sync retried every 60 seconds.
 *
 * Note where the guard actually does work: on a case-insensitive filesystem the OS already
 * collapses the two names, so nothing there can create the pair. The nodes that CREATE it are the
 * case-sensitive ones, which never feel the damage — it lands on whichever peer runs macOS or
 * Windows. That asymmetry is why this went unnoticed for 228 commits, and why the check has to
 * live on the write path rather than in the place that suffers.
 *
 * So creating the second spelling is the thing to prevent, and prevention belongs at the two
 * places a queue file comes into existence — here. If a case-variant already exists, write to it.
 * Whichever spelling arrived first wins, which is arbitrary but harmless: readers match
 * <role>.<anything>.queue.md, cursors are keyed by file name, and one file per role and node is
 * the whole invariant. `hub doctor` still reports any pair that predates this.
 *
 * The decision is a pure function over a list of names, deliberately. On the filesystem this test
 * suite mostly runs on, the OS collapses the two names, so an integration test cannot tell a
 * working guard from a missing one — removing the guard leaves every filesystem-level assertion
 * passing. Only the case-sensitive nodes exercise the branch that matters, and they are the ones
 * not running the tests. So the branch is separated out and tested on its own. */
export function pickExistingVariant(names, want) {
  const lower = want.toLowerCase();
  for (const f of names) if (f !== want && f.toLowerCase() === lower) return f;
  return null;
}

export function resolveQueueFile(qdir, role, node) {
  const want = `${role}.${node}.queue.md`;
  const exact = path.join(qdir, want);
  if (fs.existsSync(exact)) return exact;
  let names = [];
  try { names = fs.readdirSync(qdir); } catch {}
  const found = pickExistingVariant(names, want);
  return found ? path.join(qdir, found) : exact;
}

/**
 * Deliver everything past `f`'s cursor and advance it — atomically w.r.t. other
 * waiters on the SAME cursor. Without the lock, two competing workers polling one
 * shared cursor could both see size > offset in the same instant and both deliver
 * the block: "goes to exactly one of them" held by timing luck, not construction.
 * The lock scope is one offset file for the few ms of a read; a contended or stale
 * lock skips this file for THIS poll (the next poll retries) instead of failing the
 * wait. Subscribers pay the same negligible cost for no benefit (their cursor has no
 * competitor by construction) — one code path beats two. Returns the new text, or
 * null when there is nothing new.
 */
/* The cursor file carries a byte offset AND, on a second line, the header of the last block
 * delivered — the watermark. See docs/queue-invariant.md.
 *
 * Format-compatible on purpose: every existing reader does parseInt(trim(contents)), and parseInt
 * stops at the first non-digit, so an older hubd on the same node still reads the offset and
 * ignores the rest. .qstate is node-local and gitignored, so none of this reaches the mesh. */
export const readCursor = (offFile) => {
  try {
    const raw = fs.readFileSync(offFile, 'utf8');
    const nl = raw.indexOf('\n');
    return { off: parseInt(raw.trim(), 10) || 0, mark: nl === -1 ? null : (raw.slice(nl + 1).trim() || null) };
  } catch { return { off: 0, mark: null }; }
};
const writeCursor = (offFile, off, mark) => {
  fs.writeFileSync(offFile, mark ? `${off}\n${mark}\n` : String(off), 'utf8');
  shareMode(offFile);   // a cursor in a shared hub belongs to the group, or the next user stalls
};

const BLOCK_HEAD = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from .*$/gm;
const lastHeaderIn = (text) => { const m = text.match(BLOCK_HEAD); return m ? m[m.length - 1] : null; };

/* ── Read marks: how far a role's reader got, visible from every node ──
 *
 * The cursor is node-local by design, and that made every count taken anywhere but on the reader's
 * own node wrong. Measured on a live mesh: one role's queue, 71 messages; the node that wrote them
 * said 44 pending, the node that reads them said 0, and a head on the first node spent its turns on
 * a backlog that did not exist. The ack log could not settle it either: every reader, taps
 * included, appended "delivered" for every block it was handed, so a queue handed out from its
 * start seventeen times over left 361 lines for 61 ids.
 *
 * So the reader publishes its position. queues/read/<role>.<node>.json is written by the node that
 * read and by no other, and travels with the mesh: one writer per file, so no merge can conflict.
 * Per queue file it holds the header of the last block handed out, the byte offset after it, and
 * when. The header is what is trusted: offsets agree across nodes only while nobody trims the file,
 * and a trimmed or recreated file must not look read. Any node then counts a file as read up to the
 * furthest of its own cursor and every node's mark.
 *
 * Only a role's own reader writes one — the shared cursor, or a subscriber of a broadcast role. A
 * tap (queueWaitAll) watches the fleet and reads for nobody, so it writes no mark and no ack. */
const READ_DIR = 'read';
const markFile = (qdir, role, node) => path.join(qdir, READ_DIR, `${role}.${node}.json`);

/** Publish that `reader` ({ role, sub }) has been handed file `f` up to byte `off`, block `mark`. */
function recordRead(qdir, reader, f, off, mark) {
  const p = markFile(qdir, reader.role, nodeName());
  withLock(p, () => {
    const m = readJson(p, {});
    const slot = reader.sub ? ((m.subs ??= {})[reader.sub] ??= {}) : (m.files ??= {});
    slot[f] = { mark, off, at: now() };
    // A file archived since (by any node) leaves no position worth publishing.
    for (const s of [m.files || {}, ...Object.values(m.subs || {})])
      for (const k of Object.keys(s)) if (!fs.existsSync(path.join(qdir, k))) delete s[k];
    atomicWrite(p, JSON.stringify(m, null, 1) + '\n');
  });
}

/* A reader with nothing new still says how far it got, once per wait. A reader on a hubd from
 * before marks left none, and its cursor never leaves its node: until the next message arrived,
 * every other node counted a queue it had read to the end as unread — and a queue counted full
 * refuses that next message from every node but the reader's own. The cursor's watermark is the
 * header of the last block handed out, what a delivery publishes; written only where it differs. */
function publishPositions(qdir, stateDir, files, reader) {
  const have = readJson(markFile(qdir, reader.role, nodeName()), {}) || {};
  const slot = (reader.sub ? (have.subs || {})[reader.sub] : have.files) || {};
  for (const f of files) {
    const { off, mark } = readCursor(path.join(stateDir, `${f}.offset`));
    if (mark && !(slot[f] && slot[f].mark === mark)) recordRead(qdir, reader, f, off, mark);
  }
}

/** Every node's read marks for `role`, as [{ node, files, subs }]. */
function readMarks(qdir, role) {
  let names = [];
  try { names = fs.readdirSync(path.join(qdir, READ_DIR)); } catch { return []; }
  const out = [];
  for (const n of names) {
    const m = /^([^.]+)\.([^.]+)\.json$/.exec(n);   // neither a role nor a node holds a dot
    if (!m || m[1] !== role) continue;
    const j = readJson(path.join(qdir, READ_DIR, n), null);
    if (j && typeof j === 'object') out.push({ node: m[2], files: j.files || {}, subs: j.subs || {} });
  }
  return out;
}

/** The marks for file `f` — the shared reader's, or subscriber `sub`'s — as [{ node, entry }]. */
const marksFor = (marks, f, sub = null) => marks
  .map(m => ({ node: m.node, entry: sub ? (m.subs[sub] || {})[f] : m.files[f] }))
  .filter(x => x.entry && x.entry.mark);

/* The index in `text` just past the block whose header is `mark`, or -1 when no whole line of
 * `text` is the mark. Last occurrence first, the same way a shrunken file's cursor finds its
 * watermark. A block ends on the newline before the next header: where a reader's cursor stops. */
function blockEndAt(text, mark) {
  for (let at = text.lastIndexOf(mark); at !== -1; at = at ? text.lastIndexOf(mark, at - 1) : -1) {
    const end = at + mark.length;
    if ((at && text[at - 1] !== '\n') || (end < text.length && text[end] !== '\n')) continue;   // not a whole line
    const next = new RegExp(BLOCK_HEAD.source, 'gm');
    next.lastIndex = end;
    const n = next.exec(text);
    return n ? n.index - 1 : text.length;
  }
  return -1;
}

/* The byte offset just past the block a mark names, or null when the file no longer holds it. The
 * offset the mark carries is taken when the last header before it is the mark itself — one window
 * read, not the whole file; otherwise the header is searched for. `buf`, when the caller already
 * holds the file. */
function markOffset(full, size, entry, buf = null) {
  const { mark, off } = entry;
  if (Number.isInteger(off) && off > 0 && off <= size) {
    const from = Math.max(0, off - 65536);
    let win = ''; try { win = buf ? buf.subarray(from, off).toString('utf8') : readTail(full, from, off); } catch {}
    if (lastHeaderIn(win) === mark) return off;
  }
  let text; try { text = buf ? buf.toString('utf8') : fs.readFileSync(full, 'utf8'); } catch { return null; }
  const end = blockEndAt(text, mark);
  return end === -1 ? null : Buffer.byteLength(text.slice(0, end), 'utf8');
}

/* How far a file has been read: the furthest of this node's cursor `local` (null: none here) and
 * the marks `entries`. `by` is the node whose mark is furthest, null when nothing beats the cursor
 * here; `seen`, whether anything has read the file at all. */
function readPosition(full, size, local, entries, buf = null) {
  let off = local == null ? 0 : Math.min(Math.max(0, local), size), by = null, at = null, seen = local != null;
  for (const { node, entry } of entries) {
    const o = markOffset(full, size, entry, buf);
    if (o == null) continue;
    seen = true;
    if (o > off) { off = o; by = node; at = entry.at || null; }
  }
  return { off, by, at, seen };
}

/* A block's id, the `· id` of its header. Since 0.9.54 it is `<node>-<N>`, the node that wrote it
 * and a number that node counts across every queue of the hub, as a task's id is: no two blocks
 * share one. Before, it was a bare number counted per file, and "id 39" stood in twelve headers of
 * one hub, in four roles' queues; an answer or an ack that named it named any of them. Both are
 * read: a bare number as a number, the ack log's form for it. */
const ID_SRC = '(?:[a-z0-9_-]+-)?\\d+';
const ID_FULL = new RegExp(`^${ID_SRC}$`);
/** An id as the ack log keeps it: a number for a bare one, else the `<node>-<N>` string. */
export const idOf = (raw) => { const s = String(raw ?? '').trim().toLowerCase(); return /^\d+$/.test(s) ? Number(s) : s; };
const idN = (id) => (typeof id === 'number' ? id : Number(/(\d+)$/.exec(String(id))?.[1] || 0));
/** Order of two ids within one file: every bare one was written before the first `<node>-<N>`. */
export const idCompare = (a, b) => ((typeof a === 'number') !== (typeof b === 'number') ? (typeof a === 'number' ? -1 : 1) : idN(a) - idN(b));

// Block ID in a queue header: `## YYYY-MM-DD HH:MM · from <sender> · id <id>`
const BLOCK_ID_RE = new RegExp(`^## \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} · from [^\\n·]+? · id (${ID_SRC})(?![\\w-])`, 'gm');

/* Every block in `text`, header fields and body. The header is the one queueSend writes,
 * `## <ts> · from <sender>[ · id <id>][ · task #<ids>]`, matched whole so that a timestamp quoted
 * inside a message body never starts a block. */
const BLOCK_RE = new RegExp(`^## (\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}) · from ([^\\n·]+?)(?: · id (${ID_SRC}))?(?: · task #([^\\n]+))?$`, 'gm');
function blocksIn(text) {
  const out = [];
  let prev = null;
  for (const m of text.matchAll(BLOCK_RE)) {
    if (prev) out.push({ ...prev.h, body: text.slice(prev.end, m.index) });
    prev = { h: { ts: m[1], from: m[2].trim(), id: m[3] ? idOf(m[3]) : null, task: m[4] ? m[4].trim() : null, at: m.index }, end: m.index + m[0].length };
  }
  if (prev) out.push({ ...prev.h, body: text.slice(prev.end) });
  return out;
}

// ── Delivery acknowledgement ──
// When a block is delivered (cursor advanced past it), its id is recorded as "delivered".
// When the consumer confirms processing, it moves to "acked". The sender can query unacked
// blocks to detect zombie consumers that read but never responded.

function acksPath(qfile) { return qfile.replace(/\.queue\.md$/, '.acks'); }

function readAcks(acksFile) {
  try {
    const raw = fs.readFileSync(acksFile, 'utf8');
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out;
  } catch { return []; }
}

function writeAck(acksFile, id, status, extra = null) {
  fs.appendFileSync(acksFile, JSON.stringify({ id, status, ts: now(), ...(extra || {}) }) + '\n', 'utf8');
  shareMode(acksFile);
}

/* ── Not before a time ──
 * An order can name a moment it must wait for: "not before 08:41, the soak ends then". The queue had no
 * place for that, so the worker that took such an order could only leave it unacked, its loop handed it
 * out again at once, and each turn ended in "not yet": thirteen turns in an hour, and the sender woken
 * by every report. The time is a line in the ack log, {status:'deferred', until}: the sender writes it
 * with the block (queueSend notBefore), the reader on one it holds (queueDefer). Until then the block is
 * neither handed out nor counted as unacked; then the role's next wait hands it out, on any node. */
export const DEFER_MAX_MS = 30 * 86400000;
export function parseUntil(v, nowMs = Date.now()) {
  const s = String(v ?? '').trim();
  const d = /^(\d+)([mhd])$/.exec(s);
  const ms = d ? nowMs + Number(d[1]) * { m: 60000, h: 3600000, d: 86400000 }[d[2]]
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s) ? Date.parse(s) : NaN;
  if (!Number.isFinite(ms)) throw Object.assign(new Error(`a time is 2026-12-18T08:41:22Z (with its zone) or a delay from now, 90m, 12h, 2d; got ${JSON.stringify(v)}`), { code: 'bad-time' });
  if (ms <= nowMs) throw Object.assign(new Error(`${s} is already past: there is nothing to wait for`), { code: 'bad-time' });
  if (ms - nowMs > DEFER_MAX_MS) throw Object.assign(new Error(`${s} is more than ${DEFER_MAX_MS / 86400000} days ahead: make it a task, not a held message`), { code: 'bad-time' });
  return new Date(ms).toISOString();
}
/* Per block id of one ack log: handed out how often since it was last put off, the last hand-out,
 * acked, and the time it is put off to (null once it was handed out after that). */
function blockStates(acks) {
  const ids = new Map();
  for (const a of acks) {
    const id = idOf(a.id);
    const e = ids.get(id) || { n: 0, first: null, last: null, acked: false, until: null };
    if (a.status === 'acked') e.acked = true;
    else if (a.status === 'delivered') { e.n++; e.first ||= a; e.last = a; e.until = null; }
    else if (a.status === 'deferred' && a.until) { e.until = a.until; e.n = 0; }
    ids.set(id, e);
  }
  return ids;
}
const heldNow = (e, nowMs = Date.now()) => !!e && !e.acked && !!e.until && Date.parse(e.until) > nowMs;
/* A broadcast has a cursor per reader and one ack log for all of them: a block held there would be
 * passed by every reader and come back to none. */
function refuseHeldBroadcast(role, root) {
  if (subscriberRoles(root).includes(role)) throw Object.assign(new Error(`${role} is a broadcast role: its messages cannot be put off to a time`), { code: 'bad-time' });
}
/** The blocks of `text` that are put off to a later time, cut out of it. */
function withoutHeld(text, states) {
  const heads = [...text.matchAll(BLOCK_RE)];
  let out = heads.length ? text.slice(0, heads[0].index) : text;
  heads.forEach((m, i) => {
    if (m[3] && heldNow(states.get(idOf(m[3])))) return;
    out += text.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : text.length);
  });
  return out;
}

/* Where the cursor belongs after the file shrank.
 *
 * Resetting to 0 was right for a file that was RECREATED and wrong for one that was PURGED —
 * and purging is routine here: two commits removed 15531 and 13422 lines of consumed messages
 * from queue files, because the files had grown past fifteen thousand lines and hubd offers no
 * operation for trimming them. Every surviving block then got delivered a second time, silently,
 * to workers whose contract is at-most-once.
 *
 * The watermark settles it without knowing what was removed. Found in the new content: the purge
 * cut above it, so resume just past that block. Absent: it was purged together with everything
 * before it, so every remaining block postdates it and really is undelivered — and a genuinely
 * recreated file lands in the same branch and wants the same answer.
 *
 * On a repeated header — timestamps are minute-resolution, so one sender can write two identical
 * ones — take the LAST. That errs toward delivering less rather than twice, which is the
 * direction at-most-once points.
 *
 * "Absent, so everything left is newer" fails for the third way a file shrinks: ROLLED BACK to an
 * older version. Measured on a mesh node: a sync merged in the live hub dir, the merge stopped on a
 * conflict in other files, and while it stood open the queue file held the remote version with one
 * more block. A reader took that block; the abort put the local version back, 1315 bytes shorter
 * and without it, the watermark was gone, the cursor went to 0, and the worker was handed its whole
 * queue again — 337132 bytes, then 336091 on the next failed sync ten minutes later. Everything in
 * an older version of a file was handed out before the watermark was, so the blocks not newer than
 * it — an id not above its id, a time not after its time — were delivered: resume after the last
 * of those. The ack log cannot settle it: it travels with the mesh, the abort rolled it back too,
 * and that is why the one block had three "delivered" lines. The cursor is this node's and
 * outlives the abort. A recreated file, or a purge past the watermark, leaves no such block and
 * resumes at 0 as before; so does a watermark without an id.
 *
 * The watermark's block ends at the next whole header, not at the next line that starts with
 * `## `: a message may hold a markdown heading, and a cursor put there was inside the block. */
function offsetAfterShrink(text, mark) {
  if (!mark) return 0;
  const own = blockEndAt(text, mark);
  if (own !== -1) return Buffer.byteLength(text.slice(0, own), 'utf8');
  const [w] = blocksIn(mark);
  if (!w || w.id == null) return 0;
  const heads = [...text.matchAll(BLOCK_RE)];
  let end = 0;
  heads.forEach((m, i) => {
    if (m[3] && idCompare(idOf(m[3]), w.id) <= 0 && m[1] <= w.ts) end = i + 1 < heads.length ? heads[i + 1].index - 1 : text.length;
  });
  return Buffer.byteLength(text.slice(0, end), 'utf8');
}

/* Whether the block headed `head` was handed out no later than the watermark `mark`: the
 * watermark's own block, or, both with ids, one with an id not above its id and a time not after
 * its time. offsetAfterShrink's rule for a single header. */
function notAfter(head, mark) {
  if (head === mark) return true;
  const [h] = blocksIn(head), [w] = blocksIn(mark);
  return !!(h && w && h.id != null && w.id != null && idCompare(h.id, w.id) <= 0 && h.ts <= w.ts);
}

/* The last header in `full` before byte `off`: from the 64 KB before it, or from the whole start
 * when those hold none (a message longer than that). */
function headerBefore(full, off) {
  const h = lastHeaderIn(readTail(full, Math.max(0, off - 65536), off));
  return h === null && off > 65536 ? lastHeaderIn(readTail(full, 0, off)) : h;
}

/* A cursor this consumer cannot WRITE is the one failure that used to look exactly like an empty
 * queue. Measured 2026-09-14 across four live roles: 12 KB, 27 KB, 43 KB of orders sat undelivered
 * for a day while every wait answered NO_CHANGES and every send answered "delivered" (task
 * maple-98). The mechanism: mesh-sync runs as root on the fleet nodes, a root-run hub command
 * leaves a root-owned .qstate/<file>.offset behind, and the role — a different user — then fails to
 * write it. drainFile caught THAT the same way it caught a busy lock, and a busy lock is the only
 * error where "skip this poll, retry next" is the right answer.
 *
 * Two changes, and the second is the one that matters. A non-transient error is now raised instead
 * of swallowed, AND queueWait checks writability BEFORE it blocks — so the stall is reported when
 * the queue is still empty, not first discovered by the message that gets lost. */
export class QueueStalled extends Error {
  constructor(file, cause) {
    super(`queue cursor for ${path.basename(file)} cannot be written (${cause && cause.code ? cause.code : cause}): ` +
      `messages cannot be delivered and would be silently held forever. ` +
      `Fix the owner/permissions of ${file} and its directory (on a fleet node: chgrp -R <group> and chmod -R g+rwX over the hub dir), then retry.`);
    this.name = 'QueueStalled';
    this.file = file;
    this.code = cause && cause.code;
  }
}

/** Can this process advance these cursors? Returns the unwritable ones — never throws. */
export function cursorStalls(stateDir, files) {
  const out = [];
  try {
    // A state dir not there yet is judged by its parent: the first read that needs it creates it,
    // and this check must not (hub doctor and a dry hub queue gc call it, and they write nothing).
    fs.accessSync(fs.existsSync(stateDir) ? stateDir : path.dirname(stateDir), fs.constants.W_OK);
  } catch (e) { return [{ file: stateDir, code: e.code || 'EACCES' }]; }
  for (const f of files) {
    const offFile = path.join(stateDir, `${f}.offset`);
    if (!fs.existsSync(offFile)) continue;            // absent is fine: it will be created in a writable dir
    try { fs.accessSync(offFile, fs.constants.W_OK); }
    catch (e) { out.push({ file: offFile, code: e.code || 'EACCES' }); }
  }
  return out;
}

const WRITE_SETTLE_MS = 60000;
const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

/* `reader` is the role and subscriber this cursor reads for — null for a tap, which reads for
 * nobody and so leaves no ack and no read mark behind. */
function drainFile(qdir, stateDir, f, reader = null) {
  const offFile = path.join(stateDir, `${f}.offset`);
  const full = path.join(qdir, f);
  const sizeOf = () => { try { return fs.statSync(full).size; } catch { return 0; } };
  if (sizeOf() === readCursor(offFile).off) return null;   // nothing new — don't even lock
  let text, read = null;
  try {
    text = withLock(offFile, () => {
      let { off, mark } = readCursor(offFile);
      const sz = sizeOf();   // both re-read under the lock
      if (sz < off) {        // the file shrank: resume after the watermark, and deliver from there now
        /* A shorter file that holds nothing past the watermark is left alone, cursor and all: it
         * may be one caught while it is written. Measured on a mesh node: a shard stood cut at 9216
         * bytes, in the middle of a character inside the last block its reader had been handed,
         * and was whole again a minute later. The cursor went to the cut, and once the file was
         * whole the rest of that block was handed out a second time, without its header: the same
         * 411 bytes, twice in one afternoon. Left where it is, the cursor is right again the moment
         * the file is; until something past the watermark arrives there is nothing to hand out.
         * The file's last header decides it, so a poll while the file stays short reads its tail. */
        if (mark) {
          let last = null;
          try { last = sz ? lastHeaderIn(readTail(full, Math.max(0, sz - 65536), sz)) : null; } catch { return null; }
          if (!sz || (last && notAfter(last, mark))) return null;
        }
        let text = ''; try { text = fs.readFileSync(full, 'utf8'); } catch {}
        const to = Math.min(offsetAfterShrink(text, mark), sz);
        if (mark && to === sz) return null;
        off = to;
        writeCursor(offFile, off, mark);   // the watermark stays: it is still the last block handed out
      } else if (mark && off > 0 && sz > off) {
        /* Not shorter, but changed under the cursor: the last header before it is no longer the
         * watermark. A file purged and written past the old offset before the next poll, one
         * recreated, one whose earlier blocks changed length. The offset then points into some
         * other block, and what follows it would go out without its header. Resume after the
         * watermark, as for a shorter file. */
        let before;
        try { before = headerBefore(full, off); } catch { return null; }
        if (before !== mark) {
          let text = ''; try { text = fs.readFileSync(full, 'utf8'); } catch {}
          off = Math.min(offsetAfterShrink(text, mark), sz);
          writeCursor(offFile, off, mark);
        } else {
          /* The watermark is the last header before the cursor, and the cursor may still stand
           * INSIDE its block: one handed out cut short just after a newline, a cursor an older
           * hubd left at a cut, a block edited in place. What follows up to the next header is then
           * the rest of a block already handed out, and it went out as a message of its own,
           * without its header. The position is the block, not the byte: resume where it ends.
           * Only a whole line tells: a header still being written ("## 2026-1") is no line yet, and
           * whatever stands after the last newline stays ahead of the cursor. */
          const ahead = readTail(full, off, sz, { exact: true });
          if (ahead === null) return null;
          const h = ahead.search(BLOCK_HEAD);
          const rest = h === -1 ? ahead : ahead.slice(0, h);
          if (/^\s*\S[^\n]*\n/.test(rest)) {
            off += Buffer.byteLength(rest.slice(0, rest.lastIndexOf('\n') + 1), 'utf8');
            writeCursor(offFile, off, mark);
          }
        }
      }
      if (sz === off) return null;                    // a competitor drained it first
      let chunk = readTail(full, off, sz, { exact: true });
      // The file was cut between the stat and the read: hand nothing out and leave the cursor, or
      // it would move past bytes never read. The next poll sees the new size.
      if (chunk === null) return null;
      /* A tail without its newline is a file still being written: hubd ends every block with one.
       * Measured on a mesh node: a relay rewrote a shard in place every minute, and a reader that
       * came in mid-write could be handed the first part of the newest block, then, from the cut
       * on, the rest of it without its header. So the whole blocks before the last header go out,
       * and the cursor stops at that header. A file nothing has written to for a minute is taken
       * as it stands: a block appended by hand without a newline is late, not lost. */
      let to = sz;
      if (!chunk.endsWith('\n') && Date.now() - mtimeOf(full) < WRITE_SETTLE_MS) {
        let h = -1;
        for (const m of chunk.matchAll(BLOCK_HEAD)) h = m.index;
        const cut = h > 0 && chunk[h - 1] === '\n' ? h - 1 : h;
        if (cut <= 0) return null;
        chunk = chunk.slice(0, cut);
        to = off + Buffer.byteLength(chunk, 'utf8');
      }
      // The watermark AHEAD of the cursor: a file rolled back under it has its newer version back
      // (the next try of a failed merge, or the one that succeeds), and everything up to and
      // including the watermark's block was handed out before. Only a header with an id is unique
      // enough to trust here.
      if (mark && blocksIn(mark)[0]?.id != null) {
        const end = blockEndAt(chunk, mark);
        if (end !== -1) chunk = chunk.slice(end);
      }
      const last = lastHeaderIn(chunk) || mark;
      writeCursor(offFile, to, last);
      if (reader) {
        if (last) read = { off: to, mark: last };
        chunk = withoutHeld(chunk, blockStates(readAcks(acksPath(full))));   // the cursor passes it; redeliver hands it out in time
        // One "delivered" per block: handing a block out again — a cursor reset, a second
        // subscriber of a broadcast — does not deliver it again.
        try {
          const af = acksPath(full);
          const have = new Set(readAcks(af).filter(a => a.status !== 'deferred').map(a => idOf(a.id)));
          for (const m of chunk.matchAll(BLOCK_ID_RE)) {
            const id = idOf(m[1]);
            if (id && !have.has(id)) { writeAck(af, id, 'delivered', reader.holder ? { holder: reader.holder, node: nodeName() } : null); have.add(id); }
          }
        } catch {}
      }
      return chunk.trim() || null;
    });
  } catch (e) {
    // A contended lock is the ONE transient case: skip this file for this poll, retry next.
    if (e && /hub busy/.test(String(e.message))) return null;
    throw new QueueStalled(offFile, e);
  }
  // Outside the cursor's lock, and never fatal: the block is already handed out, and a mark that
  // could not be written only leaves the other nodes' counts behind until the next read.
  if (read) { try { recordRead(qdir, reader, f, read.off, read.mark); } catch {} }
  return text;
}

/**
 * Append a message block to <root>/queues/<role>.<node>.queue.md (this node's
 * own file). Creates the queues/ directory if it does not exist.
 * Returns the path to the queue file.
 *
 * @param {string} role
 * @param {string} text
 * @param {{ from: string, root?: string, node?: string }} options
 * @returns {string} path to the queue file
 */
/* Which task a message is about. A HOLD reply to a task once sat consumed in a queue while the
 * task itself stayed plain open/high with no trace of the blocker for four days — the reply and
 * the task had no way to reference each other. So a sender may name the task, the reference is
 * stamped into the block header (durable, mesh-synced, and still matching the header pattern
 * every reader already uses), and a consumer gets the ids back with the text so it can report
 * against them instead of guessing what the message was about. */
export const TASK_REF_RE = /·\s*task\s*#([^\s·]+)/gi;
export function parseTaskRefs(text) {
  const out = [];
  for (const m of String(text || '').matchAll(TASK_REF_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/* ── A queue nobody is reading takes no more ──
 *
 * Sending appends; it never waits for the reader. A reader that is behind or stopped therefore
 * gets everything at once when it comes back, and a role loop that is handed more than it can
 * hold drops it: the message that mattered is buried under the ones sent after it. So a send is
 * refused once the role already holds HUBD_QUEUE_MAX_MSGS unread messages (default 50) or
 * HUBD_QUEUE_MAX_BYTES unread bytes (default 256 KB); 0 turns either off. The hub sets its own
 * in <hub>/limits.json, {"queue": {"msgs": N, "bytes": N, "exempt": [role, ...]}}, which travels
 * with the mesh; a variable set on a node wins over it there. An owner role is exempt: a human
 * reads the file, not a loop. So is a role listed in `exempt`: one whose reader reads the file
 * itself rather than through `hub queue wait`, and so leaves no cursor, mark or ack — hubd sees
 * none of its reads, and would count its whole queue unread for ever. A role of rank `fleet` is
 * never refused either: its queue is where a head escalates, and a refused escalation left the
 * heads writing "the orchestrator is dead" without knowing whether a word of theirs got through.
 * Its depth is still shown (queuesNearFull), as the deafness it is. */
export function queueLimits() {
  let q = {};
  try { q = JSON.parse(fs.readFileSync(path.join(HUB, 'limits.json'), 'utf8')).queue || {}; } catch {}
  const own = (v, dflt) => (Number.isInteger(v) && v >= 0 ? v : dflt);
  return {
    msgs: envLimit('HUBD_QUEUE_MAX_MSGS', own(q.msgs, 50)),
    bytes: envLimit('HUBD_QUEUE_MAX_BYTES', own(q.bytes, 262144)),
    exempt: Array.isArray(q.exempt) ? q.exempt.filter(r => typeof r === 'string' && r) : [],
  };
}

/* ── What may be put before the owner ──
 *
 * An owner's queue is read by a human who looks, so nothing pushes back on a sender: on one hub it
 * reached 163 blocks, 101 unread, and most of them were technical questions the project's head was
 * there to decide. A hub says what the owner decides in <hub>/limits.json,
 * {"owner": {"classes": ["money", ...], "roles": [role, ...]}}: a message to an owner role (and to
 * any other name in `roles`) then needs one of those classes and the open task it is about. The
 * class is the sender's own statement, a field and not a guess at the text; the task is what
 * withdraws the message by itself when its cause is gone (markStale: a closed task closes it).
 * No `classes`: every message is taken, as before. */
export function ownerPolicy() {
  let o = {};
  try { o = JSON.parse(fs.readFileSync(path.join(HUB, 'limits.json'), 'utf8')).owner || {}; } catch {}
  const names = (v) => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x) : []);
  return { classes: names(o.classes), roles: [...new Set([...ownerRoles(), ...names(o.roles)])] };
}
const ownerClassLine = (cls) => `(owner class: ${cls})`;
/** The class a block to an owner was sent with: its first line, when it is exactly the one a send writes; else null. */
export function ownerClassOf(body, classes = ownerPolicy().classes) {
  const first = String(body || '').trimStart().split('\n', 1)[0];
  return classes.find(c => ownerClassLine(c) === first) || null;
}
/** Where a question goes that is not the owner's: the live head of the task's project, else the fleet role. */
function decidesInstead(taskId) {
  const live = [...roleRegistry().values()].filter(x => !['off', 'retired'].includes(x.status));
  const t = taskId == null ? null : loadTasks().tasks.find(x => String(x.id) === String(taskId));
  return (t && live.find(x => x.rank === 'head' && x.project === t.project)?.role) || live.find(x => x.rank === 'fleet')?.role || null;
}
/** The body to write for a send to `role`: with its class line for an owner, unchanged for any other role. Refuses with code `owner-class`. */
function forOwner(role, body, { from, cls, task }) {
  const { classes, roles } = ownerPolicy();
  const given = cls == null || cls === '' ? null : String(cls).trim();
  const refuse = (why) => { throw Object.assign(new Error(why), { code: 'owner-class' }); };
  if (!classes.length || !roles.includes(role)) {
    if (given) refuse(`a class belongs to a message to the owner; ${role} is ${classes.length ? 'not an owner role' : 'sent to without one: this hub sets no owner.classes in limits.json'}. Send it without the class.`);
    return body;
  }
  if (roles.includes(String(from ?? '').trim())) return body;
  const to = decidesInstead(task);
  const instead = to && to !== from ? `send it to ${to}` : 'decide it yourself and report what you did';
  if (!classes.includes(given)) refuse(`${given ? `"${given}" is no class of this hub` : `a message to ${role} needs its class`}: the owner decides only ${classes.join(', ')}. ` +
    `If it is one of these, send again with the class (--class, or owner_class). Anything else is not the owner's: ${instead}. Nothing was sent.`);
  const known = task == null ? null : loadTasks().tasks.find(x => String(x.id) === String(task));
  if (!known) refuse(`a message to ${role} names the task it is about (--task), one this hub has: the message is withdrawn by itself when that task closes. Nothing was sent.`);
  if (known.status !== 'open') refuse(`task #${known.id} is ${known.status}, so a message to ${role} about it is already withdrawn. Nothing was sent.`);
  return `${ownerClassLine(given)}\n${String(body ?? '').trim()}`;
}

/* What waits unread in `role`'s queue, as { msgs, bytes }: the blocks past the furthest read
 * position — this node's cursor and every node's read mark; for a broadcast role, the reader
 * furthest ahead in each file — and past the last block the ack log says was handed out. A reader
 * on a hubd from before read marks leaves no mark, but its acks travel with the mesh, and a reader
 * hands a file out in order: a block it acknowledged was reached past every block above it,
 * including those written before blocks had ids, which no ack can name. Every doubt is counted as
 * read: the cap refuses on this number, and a refusal must not be wrong. */
export function unreadLoad(role, { root } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const stateDir = path.join(r, '.qstate');
  const fileRe = roleFileRe(role);
  let files;
  try { files = fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch { return { msgs: 0, bytes: 0 }; }
  const marks = readMarks(qdir, role);
  const subs = new Set();
  if (subscriberRoles(r).includes(role)) {
    for (const s of subscriberDirs(stateDir)) subs.add(s);
    for (const m of marks) for (const s of Object.keys(m.subs)) subs.add(s);
  }
  const cursor = (p) => (fs.existsSync(p) ? readCursor(p).off : null);
  let msgs = 0, bytes = 0;
  const where = [];
  for (const f of files) {
    const full = path.join(qdir, f);
    let size = 0; try { size = fs.statSync(full).size; } catch { continue; }
    let off = readPosition(full, size, cursor(path.join(stateDir, `${f}.offset`)), marksFor(marks, f)).off;
    for (const s of subs) off = Math.max(off, readPosition(full, size, cursor(path.join(stateDir, s, `${f}.offset`)), marksFor(marks, f, s)).off);
    if (off >= size) continue;
    let tail; try { tail = readTail(full, off, size); } catch { continue; }
    const handed = new Set(readAcks(acksPath(full)).filter(a => a.status !== 'deferred').map(a => idOf(a.id)));
    const heads = [...tail.matchAll(BLOCK_RE)];
    let last = -1;
    heads.forEach((m, i) => { if (m[3] && handed.has(idOf(m[3]))) last = i; });
    const w = { file: f, msgs: 0, bytes: 0, since: heads[last + 1]?.[1] ?? null };
    heads.forEach((m, i) => {
      if (i <= last) return;
      const b = Buffer.byteLength(tail.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : tail.length), 'utf8');
      msgs++; bytes += b; w.msgs++; w.bytes += b;
    });
    if (w.msgs) where.push(w);
  }
  // `files`: where it waits, fullest first, each with the time of its oldest unread block. A refusal
  // that only gave the total sent the sender to a reader that looked alive, and to a list that
  // showed nothing pending, while one node's file had stood unread for a day.
  return { msgs, bytes, files: where.sort((a, b) => b.msgs - a.msgs) };
}

/** "53 in r.cedar.queue.md, unread since 2026-12-04 16:19; 2 in ..." — where an unread load waits. */
export function unreadWhere(u, n = 2) {
  return (u.files || []).slice(0, n).map(w => `${w.msgs} in ${w.file}${w.since ? `, unread since ${w.since}` : ''}`).join('; ');
}

/* The roles whose unread load has reached `ratio` of either limit, counted the way a send counts
 * it, as [{ role, msgs, bytes, full }] fullest first: the ones a send will soon be refused for, or
 * already is (`full`). An owner role or an exempt one is never refused, so never listed. */
export function queuesNearFull({ root, ratio = 0.8 } = {}) {
  const r = root ?? resolveQueueRoot();
  const lim = queueLimits();
  if (!lim.msgs && !lim.bytes) return [];
  const owners = new Set([...ownerRoles(), ...lim.exempt]);
  const fleet = fleetRoles();
  const out = [];
  for (const role of new Set(listShards(path.join(r, 'queues')).map(s => s.role))) {
    if (owners.has(role)) continue;
    let u; try { u = unreadLoad(role, { root: r }); } catch { continue; }
    const share = Math.max(lim.msgs ? u.msgs / lim.msgs : 0, lim.bytes ? u.bytes / lim.bytes : 0);
    if (share >= ratio) out.push({ role, ...u, share, full: !!((lim.msgs && u.msgs >= lim.msgs) || (lim.bytes && u.bytes >= lim.bytes)),
      ...(fleet.has(role) ? { fleet: true } : {}) });
  }
  return out.sort((a, b) => b.share - a.share).map(({ share, ...x }) => x);
}

/** The roles of rank `fleet` in the hub's role registry: sends to them are never refused. */
export function fleetRoles() {
  const out = new Set();
  try { for (const x of roleRegistry().values()) if (x.rank === 'fleet') out.add(x.role); } catch {}
  return out;
}

/* A refused send is said where the sender's own trail is read, with the depth that refused it, so a
 * head looking back sees that its addressee was deaf, not that it said nothing. One line per sender
 * and role in ten minutes: a loop that retries would otherwise fill the journal with the same line. */
function noteRefusal(sender, role, u) {
  try {
    const project = roleRegistry().get(sender)?.project || 'general';
    const since = Date.now() - 600000;
    const text = `queue full: ${role} holds ${u.msgs} unread message(s), ${u.bytes} bytes; a message from ${sender} to it was refused, not sent`;
    if (journalTail(project, 50).some(e => e.kind === 'queue-full' && e.agent === sender && e.text.startsWith(`queue full: ${role} holds `) &&
      parseTs(e.ts).getTime() >= since)) return;
    journalAppend({ ts: now(), project, agent: sender, kind: 'queue-full', text });
  } catch {}
}

/** Refuse a send of `add` bytes to `role` when its queue is already at the limit: code `queue-full`. */
function assertRoom(role, root, add, sender) {
  const lim = queueLimits();
  if ((!lim.msgs && !lim.bytes) || ownerRoles().includes(role) || lim.exempt.includes(role) || fleetRoles().has(role)) return;
  const u = unreadLoad(role, { root });
  if ((lim.msgs && u.msgs + 1 > lim.msgs) || (lim.bytes && u.bytes + add > lim.bytes)) {
    const e = new Error(`queue full: ${role} already holds ${u.msgs} unread message(s), ${u.bytes} bytes; the limit is ` +
      `${lim.msgs || 'no'} messages / ${lim.bytes || 'no'} bytes (HUBD_QUEUE_MAX_MSGS / HUBD_QUEUE_MAX_BYTES, or queue in <hub>/limits.json). ` +
      (u.files?.length ? `They wait ${unreadWhere(u)}: no reader there has read or acked past them. ` : '') +
      `Its reader is behind or stopped, and more messages only bury the first ones: check it (hub queue status ${role}) before sending again. ` +
      'An escalation goes to a role of rank fleet, which is never refused.');
    e.code = 'queue-full';
    e.unread = u;
    noteRefusal(sender, role, u);
    throw e;
  }
}

/** The N of `id` when it is one of node `nk`'s, `<nk>-<N>`; else 0. */
const ownN = (id, nk) => { const m = /^(.+)-(\d+)$/.exec(String(id ?? '')); return m && m[1] === nk ? Number(m[2]) : 0; };
/** The highest N of the node's own ids in the headers of a queue file's `text`. */
function highestOwnN(text, nk) {
  let n = 0;
  for (const m of text.matchAll(BLOCK_ID_RE)) n = Math.max(n, ownN(m[1], nk));
  return n;
}

/* The next N of node `nk`'s block ids: one past its counter and past `floor`. The counter is in
 * .qstate, node-local, as only this node writes ids with its name; a node without one, new or freshly
 * cloned, starts past the highest N in its own queue files and their ack logs, which the mesh
 * carries. Taken under a lock, so two sends at once never take one number. A counter that cannot
 * be locked or written is not trusted again: it is removed, and N comes from that scan. */
const ID_LOCK_WAIT_MS = 40000;   // past the 30 s after which an abandoned lock is taken over
function nextBlockN(root, nk, floor) {
  const counter = path.join(root, '.qstate', `ids.${nk}`);
  const scan = () => {
    const qdir = path.join(root, 'queues');
    let n = 0;
    for (const s of listShards(qdir)) {
      if (nodeKey(s.node) !== nk) continue;
      const full = path.join(qdir, s.file);
      try { n = Math.max(n, highestOwnN(fs.readFileSync(full, 'utf8'), nk)); } catch {}
      for (const a of readAcks(acksPath(full))) n = Math.max(n, ownN(a.id, nk));
    }
    // a file read through moves to the archive (rotateReadQueue); its ids are still this node's
    const adir = path.join(qdir, 'archive');
    let arch = []; try { arch = fs.readdirSync(adir); } catch {}
    for (const f of arch) {
      const full = path.join(adir, f);
      if (/\.queue\.md$/.test(f)) { try { n = Math.max(n, highestOwnN(fs.readFileSync(full, 'utf8'), nk)); } catch {} }
      else if (/\.acks$/.test(f)) for (const a of readAcks(full)) n = Math.max(n, ownN(a.id, nk));
    }
    return n;
  };
  try {
    fs.mkdirSync(path.dirname(counter), { recursive: true });
    return withLock(counter, () => {
      let last = NaN;
      try { last = parseInt(fs.readFileSync(counter, 'utf8'), 10); } catch {}
      const n = Math.max(Number.isInteger(last) && last >= 0 ? last : scan(), floor) + 1;
      fs.writeFileSync(counter, n + '\n', 'utf8');
      shareMode(counter);
      return n;
    }, ID_LOCK_WAIT_MS);
  } catch (e) {
    /* A lock that is held is not a counter that cannot be used. On a disk that stalled (I/O
     * pressure 36%, a role's full test run) senders stood in line past the two seconds a lock
     * waited then, fell through to here, dropped the counter and each took the scan's number: 150
     * sends at once got 140 distinct ids. A number is never taken outside the lock: the line is
     * waited out, and a send that still cannot have the lock is refused, not numbered by guess. */
    if (e && e.code === 'HUB_BUSY') throw e;
    try { fs.rmSync(counter, { force: true }); } catch {}
    return Math.max(scan(), floor) + 1;
  }
}

/* A queue file is a segment, not a lifetime (task 397). Git stores a new blob of the whole file on
 * each commit that touches it: a role's file of 2.8 MB, sent to a hundred times a day, was 275 MB a
 * day of a sync. Past the segment size, and only once its reader has read every block in it, the
 * sender's file moves to queues/archive/ (with its ack log and cursor, as gc moves one) and the next
 * block starts a new file. A reader whose mark is in the old file finds the new one shorter and
 * resumes after the last block it was handed (offsetAfterShrink); ids go on from the node's
 * counter, the archive included. A file with a block unread stays where it is. */
function rotateReadQueue(root, role, qfile) {
  try {
    if (fs.statSync(qfile).size <= segmentBytes()) return null;
    const name = path.basename(qfile);
    if ((unreadLoad(role, { root }).files || []).some(w => w.file === name)) return null;
    // a block put off is behind the cursor and still to be handed out: its file stays
    if ([...blockStates(readAcks(acksPath(qfile))).values()].some(e => !e.acked && e.until)) return null;
    return archiveQueueFile(root, name);
  } catch { return null; }
}

/* The block a send wrote, as its caller can name it: {file, id}. The id is the one in the block's
 * header (`pine-12`), the one a reader acks it by and `hub queue list` shows, so a sender can ack,
 * forward or quote its own message later. queueSend keeps returning the file, as it always did. */
export function queueSendBlock(role, text, { from, root, node, task, notBefore } = {}) {
  // A queue block is a durable, mesh-synced write that says "from <sender>" forever —
  // so the sender is held to the same rule as every other author. This used to default
  // to 'unknown' (CLI) / 'mcp' (server): exactly the placeholders requireAuthor refuses
  // everywhere else, on the one durable channel that skipped the rule. The MCP floor
  // (HUBD_AGENT) fills an omitted `from` before it reaches here.
  const sender = requireAuthor(from, 'from');
  assertRole(role);
  // a role switched off reads nothing: every path that writes a block refuses here (see roleOffState)
  refuseOffRole(role, 'a queue message');
  const body = assertProse(String(text ?? '').trim(), 'message');
  const until = notBefore == null ? null : parseUntil(notBefore);
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  fs.mkdirSync(qdir, { recursive: true });
  const nd = node || nodeName();
  const qfile = resolveQueueFile(qdir, role, nd);

  const ts = now();
  // Block identity, `<node>-<N>`: the sender can ask "was this block delivered?", the consumer acks
  // one block by it, and an answer to an escalation quotes it. N is the node's counter, and also
  // past every id of this node the file and its ack log still hold: a file emptied or replaced by
  // hand once started again at 1, and its new id 1 was then already "delivered" or "acked" by the
  // old file's lines.
  const nk = nodeKey(nd);
  let floor = 0;
  try { floor = highestOwnN(fs.readFileSync(qfile, 'utf8'), nk); } catch {}
  for (const a of readAcks(acksPath(qfile))) floor = Math.max(floor, ownN(a.id, nk));
  const blockId = `${nk}-${nextBlockN(r, nk, floor)}`;
  rotateReadQueue(r, role, qfile);
  // The task ref goes AFTER "from <sender>", so the header still matches the `## <ts> · from `
  // prefix every existing reader (peekQueueDepth, doctor, the archive) keys on.
  const ref = (task ?? '') !== '' ? ` · task #${String(task).trim()}` : '';
  const entry = `\n## ${ts} · from ${sender} · id ${blockId}${ref}\n${body}\n`;
  assertRoom(role, r, Buffer.byteLength(entry, 'utf8'), sender);

  // before the block itself: a reader that sees the block must already see that it waits
  if (until) writeAck(acksPath(qfile), blockId, 'deferred', { until, by: sender });
  // append is atomic on POSIX for small writes (same guarantee as Python version)
  fs.appendFileSync(qfile, entry, 'utf8');
  shareMode(qfile);          // a queue file another user must append to as well
  // A queue reply is the one write that never touches the journal, and it is exactly how an
  // owner answers a button — so presence would miss the human's most characteristic act.
  touchPresenceIfOwner(sender);
  return { file: qfile, id: blockId, ...(until ? { notBefore: until } : {}) };
}

/** Append a message to a role's queue; returns the queue file it went to. */
export function queueSend(role, text, opts = {}) { return queueSendBlock(role, text, opts).file; }

/**
 * Block until new content appears in ANY of this role's queue files
 * (<role>.<node>.queue.md for every node, plus the legacy <role>.queue.md).
 *
 *   - Per-file byte offset in <root>/.qstate/<file>.offset.
 *   - Each poll: for every source file, deliver bytes past its offset; if a file
 *     shrank (purged, rolled back, recreated) resume after the last block already
 *     handed out (see offsetAfterShrink), at 0 when there is none.
 *   - New content from several files in one poll is concatenated.
 *   - Poll every 2000 ms until `timeout` seconds elapse.
 *
 * Single-consumer guard: advisory warning if another live waiter is detected
 *   (marker <root>/.qstate/<role>.waiter, refreshed each poll, removed on exit).
 *
 * @param {string} role
 * @param {{ timeout?: number, root?: string }} options
 * @returns {Promise<{ changed: true, text: string } | { changed: false }>}
 */
/* ── A role's queue as a view on its tasks ──
 *
 * Orders and tasks were two stores, and work fell between them. An order taken by a turn that did
 * nothing was gone while its task stayed open; a cancellation queued BEHIND the order it cancelled
 * arrived after the order was executed; "a task is assigned and no order was ever sent" was a whole
 * class of idle time that only an outside observer could see. So the work itself becomes the queue:
 *
 *   - the view is the role's open, ready tasks (every dependency closed), most urgent first;
 *   - reading it consumes nothing — a task leaves the view only when it is closed;
 *   - starting is a claim on `task:<id>` with a TTL; while it holds, the task is in progress and
 *     not offered again, and when it lapses (a dead session, an abandoned turn) the task is back;
 *   - cancelling is closing the task, so there is nothing left in the queue to execute;
 *   - "idle" is a ready task with no claim — one read of the hub, no inference from a loop's text.
 *
 * Messages keep working exactly as before and ride along: the newest blocks that name a task are
 * attached to it, so a clarification is read with the work it clarifies. */

export function roleWork(role, { root, messages = 5 } = {}) {
  const tasks = loadTasks().tasks;
  const { list } = eligibleOpen(tasks, { assignee: role });
  const claims = activeClaims(loadClaims().claims || []);
  const today3 = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const blocks = recentBlocks({ root, to: [role], textChars: 2000 }).filter(b => b.task);
  return [...list].sort(byUrgency(today3)).map(t => {
    const c = claims.find(x => x.area === taskClaimArea(t.id));
    const until = c ? new Date(parseTs(c.since).getTime() + (c.ttlMin ?? 240) * 60000).toISOString().slice(0, 16).replace('T', ' ') : null;
    const about = blocks.filter(b => b.task === String(t.id)).slice(-messages)
      .map(b => ({ ts: b.ts, from: b.from, id: b.id, text: b.text }));
    return { id: t.id, project: t.project, title: taskTitle(t.text), text: t.text, importance: t.importance || null,
      deadline: t.deadline || null, claim: c ? { agent: c.agent, since: c.since, until, note: c.note || null } : null,
      ...(about.length ? { messages: about } : {}) };
  });
}

/** The delivered text split back into blocks, with the ones about closed tasks held back: a
 *  cancellation closes the task, and the order still sitting in the file must not run after it. */
function withholdClosed(text) {
  const tasks = new Map(loadTasks().tasks.map(t => [String(t.id), t]));
  const heads = [...String(text).matchAll(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from .*$/gm)];
  if (!heads.length) return { text, skipped: [] };
  const keep = [String(text).slice(0, heads[0].index)], skipped = [];
  heads.forEach((h, i) => {
    const block = String(text).slice(h.index, i + 1 < heads.length ? heads[i + 1].index : undefined);
    const refs = parseTaskRefs(h[0]);
    const closed = refs.length && refs.every(r => tasks.has(r) && tasks.get(r).status !== 'open');
    if (closed) skipped.push({ header: h[0], tasks: refs, status: refs.map(r => tasks.get(r).status) });
    else keep.push(block);
  });
  return { text: keep.join('').trim(), skipped };
}

/* A block handed out is not a block handled. The cursor moves when a block is read, and a turn that
 * died before it did anything took the block with it: the queue read "pending 0, delivered = total",
 * healthy, and four orders of one head were lost in a day, each sent again by hand.
 *
 * So a block is LEASED to the session that took it. Its "delivered" line names that session (the
 * MCP client's pid and start time, the identity session.mjs already gives a cursor) and its node.
 * While that session lives the block is its own, however long the turn; once the session is gone
 * and the block was never acked, the next wait for the role on that node hands it out again, marked,
 * up to REDELIVER_MAX hand-outs in all. Nothing is guessed from time: a dead holder is a fact. A
 * block whose task is closed is not handed out again; a block taken on another node, by the CLI (its
 * parent is a shell that is gone at once), or before leases existed, has no holder to check and
 * stays as it was. */
export const REDELIVER_MAX = 3;
export function holderGone(holder) {
  const m = /^p-(\d+)(?:-(.+))?$/.exec(String(holder || ''));
  if (!m) return false;                                      // not a holder we can check
  const pid = Number(m[1]);
  if (!pidAlive(pid)) return true;
  return !!m[2] && startToken(pid) !== m[2];                 // the pid lives on in another process
}
export function redeliverable(role, { root, node = nodeName(), gone = holderGone } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const fileRe = roleFileRe(role);
  let files = []; try { files = fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch { return []; }
  const open = new Map(loadTasks().tasks.map(t => [String(t.id), t.status]));
  const out = [];
  for (const f of files) {
    const due = [...blockStates(readAcks(acksPath(path.join(qdir, f))))].filter(([, e]) => !e.acked && !heldNow(e) &&
      (e.until || (e.n < REDELIVER_MAX && e.last && e.last.holder && e.last.node === node && gone(e.last.holder))));
    if (!due.length) continue;
    let text = ''; try { text = fs.readFileSync(path.join(qdir, f), 'utf8'); } catch { continue; }
    const blocks = blocksIn(text);
    for (const [id, e] of due) {
      const b = blocks.find(x => x.id === id);
      if (!b) continue;
      const tasks = b.task ? b.task.split(/[\s,#]+/).filter(Boolean) : [];
      if (tasks.length && tasks.every(t => open.has(t) && open.get(t) !== 'open')) continue;
      const nl = text.indexOf('\n', b.at);
      const head = text.slice(b.at, nl === -1 ? undefined : nl);
      out.push({ file: f, id, n: e.n,
        text: `${head}\n(${e.until ? `held until ${e.until}, due now` : `again, ${e.n + 1} of ${REDELIVER_MAX}: the session that took it at ${e.last.ts} ended without acking it`}; when it is handled: hub queue ack ${role} ${id})${b.body.replace(/\s+$/, '')}\n` });
    }
  }
  return out;
}
function redeliver(role, r, holder) {
  const again = redeliverable(role, { root: r });
  for (const a of again) writeAck(acksPath(path.join(r, 'queues', a.file)), a.id, 'delivered', holder ? { holder, node: nodeName() } : null);
  return again;
}

export async function queueWait(role, { timeout = 540, root, subscriber, fromNow = false, work = false, holder = null } = {}) {
  assertRole(role);
  assertSubscriber(subscriber);
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  // A subscriber gets its OWN cursor namespace, the same trick queueWaitAll already
  // uses for __watchall__: several sessions can then subscribe to one role without
  // consuming each other's messages. Two conditions, both required: the caller has an
  // identity to be a subscriber WITH, and the role is declared a fan-out role. Absent
  // either, the cursor stays where it has always been — shared per node — so competing
  // workers keep at-most-once delivery and existing offsets keep working.
  const declared = subscriberRoles(r).includes(role);
  const fanout = !!subscriber && declared;
  const stateDir = fanout ? path.join(r, '.qstate', subscriber) : path.join(r, '.qstate');
  // Declaring the role is the fix for the conflict recorded below; once declared, stop
  // reporting it. Cheap: clearEnvObservation only writes when it actually holds one.
  if (declared) clearEnvObservation('cursor-conflict', role);

  fs.mkdirSync(qdir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // Ensure this node's own file exists (so a fresh waiter has a file to track). Through
  // resolveQueueFile, so a waiter never creates a second spelling of a file already here — the
  // other half of the deadlock, and the easier half to miss, since waiting looks read-only.
  const ownFile = resolveQueueFile(qdir, role, nodeName());
  if (!fs.existsSync(ownFile)) { fs.writeFileSync(ownFile, '', 'utf8'); shareMode(ownFile); }

  // Match <role>.queue.md (legacy) and <role>.<node>.queue.md (per-host). Node
  // names have no dots, so a single optional [^.]+ segment is exact per role.
  const fileRe = roleFileRe(role);
  // A cursor that does not exist yet reads as offset 0, so a NEW subscriber
  // namespace replays the whole queue on its first wait. For a human joining a
  // broadcast that is right — the history is the point. For a supervisor whose
  // only job is to notice the NEXT message it is wrong twice over: it fires
  // immediately with a payload of already-handled traffic, and it does so every
  // time the subscriber name changes. Observed for real: declaring a role
  // fan-out and starting a monitor delivered 74 KB of the day's own backlog as
  // if it had just arrived.
  //
  // fromNow seeds any missing cursor at each file's current end, so the first
  // wait blocks on what happens next. Deliberately only seeds MISSING cursors:
  // an existing one is never rewound or skipped forward, or a restarted monitor
  // would silently drop whatever landed while it was down.
  if (fromNow) {
    fs.mkdirSync(stateDir, { recursive: true });
    for (const f of (() => { try { return fs.readdirSync(qdir).filter(x => fileRe.test(x)); } catch { return []; } })()) {
      const off = path.join(stateDir, `${f}.offset`);
      if (!fs.existsSync(off)) {
        let size = 0; try { size = fs.statSync(path.join(qdir, f)).size; } catch {}
        fs.writeFileSync(off, String(size), 'utf8'); shareMode(off);
      }
    }
  }
  const waiterFile = path.join(stateDir, `${role}.waiter`);

  const sourceFiles = () => {
    try { return fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch { return []; }
  };

  function writeWaiter() {
    fs.writeFileSync(waiterFile, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }), 'utf8');
    shareMode(waiterFile);
  }

  // A marker whose process is gone is litter, not a competitor: the `finally` below only runs on a
  // clean exit, so every killed session (a fleet respawn, a client restart) left one behind. Six sat
  // on two nodes on 2026-09-14, and each new waiter reported a conflict that did not exist. Clear it
  // here — the only place that already knows whether the pid is alive.
  try {
    const w = JSON.parse(fs.readFileSync(waiterFile, 'utf8'));
    if (w.pid !== process.pid && !pidAlive(w.pid)) { try { fs.unlinkSync(waiterFile); } catch {} }
  } catch { /* no marker or unreadable — fine */ }

  // Single-consumer guard: warn if a fresh, live competing waiter exists.
  let competitor = null;
  try {
    const w = JSON.parse(fs.readFileSync(waiterFile, 'utf8'));
    if (w.pid !== process.pid && (Date.now() - new Date(w.since).getTime()) < 10000 && pidAlive(w.pid)) competitor = w;
  } catch { /* no marker or unreadable — fine */ }
  // A subscriber id that outlives the process (HUBD_AGENT, HUBD_SESSION, --as) can be held by two
  // live sessions at once — two sessions on one machine with the same HUBD_AGENT. They then split a
  // broadcast between them, each seeing half. Recorded while it is true, cleared when it is not.
  const sharedKey = fanout ? `${role} as ${subscriber}` : null;
  if (competitor) {
    // Sharing a cursor is the conflict, not sharing a role: distinct subscribers
    // have their own cursor namespace and never reach this warning.
    process.stderr.write(`warning: another waiter (pid ${competitor.pid}) shares this cursor — one live consumer per cursor\n`);
    // stderr is invisible to an MCP client, so this used to be a warning nobody read.
    // Record it: an env check turns it into "declare the role, or run one waiter".
    if (!declared) recordEnvObservation('cursor-conflict', role);
    else if (sharedKey) recordEnvObservation('subscriber-shared', sharedKey);
  } else if (sharedKey) clearEnvObservation('subscriber-shared', sharedKey);
  // A work queue that is back to one waiter is healthy again: cleared the same way, or the notice
  // outlives its cause forever — on one fleet it rode on every tool answer for a day after the
  // duplicate waiters were gone, and an orchestrator escalated it as a live defect.
  else if (!declared) clearEnvObservation('cursor-conflict', role);

  // Before blocking, not after: a consumer that cannot advance its cursors would otherwise sit in a
  // long-poll that can only ever answer NO_CHANGES, and the first message to arrive would be the one
  // that discovers it — by being lost. Checked every call, because ownership changes underneath a
  // long-lived waiter (a root-run command, a git pull as another user).
  {
    const bad = cursorStalls(stateDir, sourceFiles());
    if (bad.length) throw new QueueStalled(bad[0].file, { code: bad[0].code });
  }
  const reader = { role, sub: fanout ? subscriber : null, holder: fanout ? null : holder };
  // Never fatal: a mark that could not be written only leaves the other nodes' counts behind.
  try { publishPositions(qdir, stateDir, sourceFiles(), reader); } catch {}

  writeWaiter();
  try {
    const deadline = Date.now() + timeout * 1000;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const parts = [];
      const stalled = [];
      for (const f of sourceFiles()) {
        let t = null;
        // One unreadable cursor must not hide the files that ARE deliverable — but it is
        // reported either way, never swallowed.
        try { t = drainFile(qdir, stateDir, f, reader); }
        catch (e) { if (e && e.name === 'QueueStalled') { stalled.push(e); continue; } throw e; }
        if (t) parts.push(t);
      }
      // With `work`, the role's ready tasks are part of what wakes it: an unclaimed one means there
      // is something to do whether or not a message arrived — including after a turn that did
      // nothing with it, which is exactly the case where a consumed order used to be lost.
      // Nothing new on the shared cursor: a block handed out earlier and never acked comes again.
      let again = [];
      if (!parts.length && !fanout) { again = redeliver(role, r, holder); if (again.length) parts.push(again.map(a => a.text).join('\n')); }
      const view = work ? roleWork(role, { root: r }) : null;
      const offered = view ? view.filter(w => !w.claim) : [];
      if (parts.length || offered.length) {
        let text = parts.join('\n').trim();
        let skipped = [];
        if (work && text) ({ text, skipped } = withholdClosed(text));
        const tasks = parseTaskRefs(text);
        if (text || offered.length || skipped.length) {
          return { changed: true, text, ...(tasks.length ? { tasks } : {}), ...(again.length ? { redelivered: again.map(a => a.id) } : {}),
            ...(view ? { work: view, offered: offered.map(w => w.id) } : {}),
            ...(skipped.length ? { skipped } : {}),
            ...(stalled.length ? { stalled: stalled.map(s => ({ file: s.file, code: s.code })) } : {}) };
        }
      }
      if (stalled.length) throw stalled[0];
      if (Date.now() >= deadline) return { changed: false };

      writeWaiter();
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  } finally {
    try { fs.unlinkSync(waiterFile); } catch {}
  }
}

/**
 * Block until new content appears in ANY queue file, across every role — a
 * supervisory subscription for an orchestrator that reacts to whichever agent
 * reports first, instead of polling role-by-role or ssh-ing into each host to
 * check.
 *
 * NOT the same consumer as a role's own `queueWait(role)` — this uses a
 * SEPARATE offset namespace (.qstate/__watchall__/<file>.offset), so watching
 * everything never steals a message from a role's own consumer (a competing-worker
 * role keeps its at-most-once delivery; this is a tap, not a competing reader).
 *
 * A tap is a subscriber by definition, so a `subscriber` here always gets its own
 * cursor and needs no role declaration: several orchestrators may watch the fleet at
 * once, and none of them consumes from anyone.
 *
 * @param {{ timeout?: number, root?: string }} options
 * @returns {Promise<{ changed: true, events: Array<{ role: string, node: string|null, text: string }> } | { changed: false }>}
 */
export async function queueWaitAll({ timeout = 540, root, subscriber } = {}) {
  assertSubscriber(subscriber);
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  // Same reasoning as queueWait: __watchall__ already keeps taps off a role's own
  // consumer, but two orchestrators tapping at once still shared one cursor.
  const stateDir = subscriber
    ? path.join(r, '.qstate', '__watchall__', subscriber)
    : path.join(r, '.qstate', '__watchall__');

  fs.mkdirSync(qdir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // Any <role>.queue.md or <role>.<node>.queue.md — no role filter.
  const fileRe = /^[^.]+(\.[^.]+)?\.queue\.md$/;
  const waiterFile = path.join(stateDir, 'waiter');

  const sourceFiles = () => {
    try { return fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch { return []; }
  };

  function parseFile(f) {
    const m = f.match(/^(.+?)(?:\.([^.]+))?\.queue\.md$/);
    return m ? { role: m[1], node: m[2] || null } : { role: f, node: null };
  }

  function writeWaiter() {
    fs.writeFileSync(waiterFile, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }), 'utf8');
    shareMode(waiterFile);
  }

  try {
    const w = JSON.parse(fs.readFileSync(waiterFile, 'utf8'));
    if (w.pid !== process.pid && !pidAlive(w.pid)) { try { fs.unlinkSync(waiterFile); } catch {} }
    else if (w.pid !== process.pid && (Date.now() - new Date(w.since).getTime()) < 10000 && pidAlive(w.pid)) {
      process.stderr.write(`warning: another all-queues waiter (pid ${w.pid}) is active\n`);
    }
  } catch { /* no marker or unreadable — fine */ }

  {
    const bad = cursorStalls(stateDir, sourceFiles());
    if (bad.length) throw new QueueStalled(bad[0].file, { code: bad[0].code });
  }

  writeWaiter();
  try {
    const deadline = Date.now() + timeout * 1000;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const events = [];
      const stalled = [];
      for (const f of sourceFiles()) {
        let t = null;
        try { t = drainFile(qdir, stateDir, f); }
        catch (e) { if (e && e.name === 'QueueStalled') { stalled.push(e); continue; } throw e; }
        if (t) {
          const { role, node } = parseFile(f);
          const tasks = parseTaskRefs(t);
          events.push({ role, node, text: t, ...(tasks.length ? { tasks } : {}) });
        }
      }
      if (events.length) return { changed: true, events, ...(stalled.length ? { stalled: stalled.map(s => ({ file: s.file, code: s.code })) } : {}) };
      if (stalled.length) throw stalled[0];
      if (Date.now() >= deadline) return { changed: false };

      writeWaiter();
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  } finally {
    try { fs.unlinkSync(waiterFile); } catch {}
  }
}

/**
 * Non-consuming peek at how many messages are waiting in a role's queue — for
 * hub_brief/hub_presence to show "N queued for role X" without stealing from
 * the role's own hub_queue_wait consumer. Reads the SAME per-file byte offsets
 * queueWait uses (.qstate/<file>.offset), and every node's read marks, but never
 * writes either, so calling this never advances anyone's read position.
 *
 * @param {string} role
 * @param {{ root?: string }} options
 * @returns {{ pending: number, oldestWaiting: string|null }}
 */
export function peekQueueDepth(role, { root } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const stateDir = path.join(r, '.qstate');
  const fileRe = roleFileRe(role);
  let files;
  try { files = fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch { return { pending: 0, oldestWaiting: null }; }
  const marks = readMarks(qdir, role);

  let pending = 0, oldest = null;
  for (const f of files) {
    const offFile = path.join(stateDir, `${f}.offset`);
    let size = 0; try { size = fs.statSync(path.join(qdir, f)).size; } catch {}
    const { off } = readPosition(path.join(qdir, f), size, fs.existsSync(offFile) ? readCursor(offFile).off : null, marksFor(marks, f));
    if (size <= off) continue;
    // A file this user cannot read is a stall for doctor to name, not a crash inside hub_brief.
    let tail;
    try { tail = readTail(path.join(qdir, f), off, size); } catch { continue; }
    // Match the FULL block header (incl. "· from") that queueSend writes — a bare
    // timestamp pattern also matched such a line quoted inside a message body and
    // inflated the count.
    const heads = tail.match(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from /gm) || [];
    pending += heads.length;
    for (const h of heads) {
      const ts = h.slice(3, 19);
      if (!oldest || ts < oldest) oldest = ts;
    }
  }
  return { pending, oldestWaiting: oldest };
}

function findBlock(role, id, root) {
  // the ack log compares a bare id as a number, and a "12" from a client would never match its own ack
  let blockId = idOf(id);
  if (typeof blockId === 'number' ? !(Number.isInteger(blockId) && blockId >= 1) : !ID_FULL.test(blockId))
    throw new Error(`block id is the "· id" of the block's header, as "pine-12" (a bare positive number for a block from before 0.9.54), got ${JSON.stringify(id)}`);
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const fileRe = roleFileRe(role);
  let files;
  try { files = fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch { files = []; }
  const texts = new Map();
  for (const f of files) { try { texts.set(f, fs.readFileSync(path.join(qdir, f), 'utf8')); } catch {} }
  const idsIn = (t) => [...t.matchAll(BLOCK_ID_RE)].map(m => idOf(m[1]));
  if (typeof blockId === 'number' && ![...texts.values()].some(t => idsIn(t).includes(blockId))) {
    const hits = [...new Set([...texts.values()].flatMap(t => idsIn(t).filter(x => typeof x === 'string' && idN(x) === blockId)))];
    if (hits.length > 1) throw new Error(`block id ${blockId} is ambiguous in ${role}'s queue: ${hits.join(', ')} end in it; ack by the whole id`);
    if (hits.length === 1) blockId = hits[0];
  }
  const holders = [...texts].filter(([, text]) => idsIn(text).includes(blockId)).map(([f]) => f);
  return { blockId, qdir, files, holders };
}

/** Confirm that a delivered block was processed by the consumer.
 *  Writes "acked" to the blocks ack file, or "delivered" if not yet recorded.
 *  Idempotent: acking an already-acked block is a no-op.
 *
 *  `id` is the header's: `pine-12`, or a bare number for a block from before 0.9.54. A bare number
 *  that no header holds is read as the one `<node>-<N>` id ending in it, as a task's is; with
 *  several, nothing is acked and the error names them.
 *  @returns {{ ok: true, id: number|string, status: string }} */
export function queueAck(role, id, { root } = {}) {
  const { blockId, qdir, files, holders } = findBlock(role, id, root);
  // A bare id from before 0.9.54 is per file: "1" can be acked in one node's file and still
  // waiting in another's. Ack it in the first file that holds it and has not acked it; an id every
  // such file has acked is already done.
  for (const f of holders) {
    const af = acksPath(path.join(qdir, f));
    const acks = readAcks(af);
    if (acks.some(a => idOf(a.id) === blockId && a.status === 'acked')) continue;
    if (!acks.some(a => idOf(a.id) === blockId)) writeAck(af, blockId, 'delivered');
    writeAck(af, blockId, 'acked');
    return { ok: true, id: blockId, status: 'acked' };
  }
  if (holders.length) return { ok: true, id: blockId, status: 'acked' }; // acked in every file that holds it
  // a block whose text is gone (gc) but whose ack log still names it
  for (const f of files) if (readAcks(acksPath(path.join(qdir, f))).some(a => idOf(a.id) === blockId)) return { ok: true, id: blockId, status: 'acked' };
  throw new Error(`block id ${blockId} not found in any queue file for role ${role}`);
}

/** Put a block off to a later time: not handed out, not counted as unacked, until then.
 *  @returns {{ ok: true, id: number|string, status: 'deferred', until: string }} */
export function queueDefer(role, id, until, { root, by = null } = {}) {
  const at = parseUntil(until);
  refuseHeldBroadcast(role, root ?? resolveQueueRoot());
  const { blockId, qdir, holders } = findBlock(role, id, root);
  for (const f of holders) {
    const af = acksPath(path.join(qdir, f));
    if (blockStates(readAcks(af)).get(blockId)?.acked) continue;
    writeAck(af, blockId, 'deferred', { until: at, ...(by ? { by } : {}) });
    return { ok: true, id: blockId, status: 'deferred', until: at };
  }
  throw new Error(holders.length ? `block ${blockId} is already acked: there is nothing to put off` : `block id ${blockId} not found in any queue file for role ${role}`);
}

/** Return blocks that have been delivered but not yet acked.
 *  @returns {{ blocks: Array<{id, status, ts, roleFile}>, total: number }} */
export function getUnacked(role, { root } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const fileRe = roleFileRe(role);
  let files;
  try { files = fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch { return { blocks: [], total: 0 }; }
  const blocks = [], deferred = [];
  let acked = 0;
  for (const f of files) {
    // The ack log is append-only, so an acked block still has its "delivered" line: an id is
    // unacked only while no "acked" line follows it, and a redelivery does not count it twice.
    const log = readAcks(acksPath(path.join(qdir, f)));
    acked += log.filter(a => a.status === 'acked').length;
    for (const [id, e] of blockStates(log)) {
      if (e.acked) continue;
      if (heldNow(e)) deferred.push({ id, until: e.until });
      else if (e.first) blocks.push({ id: e.first.id, status: 'delivered', ts: e.first.ts, roleFile: f });
    }
  }
  // The total runs from the role's first delivery: a reader that answers every block and acks none
  // shows hundreds, and a sender read that as a reader that stopped. What came in the last day, and
  // how old the oldest is, say whether anything is waiting now.
  const dayAgo = Date.now() - 86400000;
  const ms = (b) => { const t = b.ts ? parseTs(b.ts).getTime() : NaN; return Number.isFinite(t) ? t : null; };
  const recent = blocks.filter(b => (ms(b) ?? 0) >= dayAgo).length;
  const oldest = blocks.map(ms).filter(x => x != null).sort((x, y) => x - y)[0];
  return { blocks, deferred, total: blocks.length, acked, recent, oldest: oldest != null ? new Date(oldest).toISOString().slice(0, 16).replace('T', ' ') : null };
}

/* A reply is an ack. The recipient of a block about task T that sends anything about T has handled
 * the block: it answered. The answer is a send about T (queueSendChecked) or a report that closed T
 * (DONE: #T in hub_report, which core.mjs reaches through setReportReplyAck). Measured on one head:
 * 304 "unacked", most of them answered within minutes and never acked, and a sender escalated a
 * reader that was alive. Acks the replying role's delivered blocks that carry "· task #T"; returns
 * their ids. */
export function ackRepliedBlocks(role, task, { root } = {}) {
  if (!role || task == null || task === '') return [];
  const r = root ?? resolveQueueRoot();
  let u; try { u = getUnacked(role, { root: r }); } catch { return []; }
  if (!u.total) return [];
  const qdir = path.join(r, 'queues');
  const want = String(task).replace(/^#/, '');
  const done = [];
  const texts = new Map();
  for (const b of u.blocks.slice(-500)) {
    if (!texts.has(b.roleFile)) { try { texts.set(b.roleFile, fs.readFileSync(path.join(qdir, b.roleFile), 'utf8')); } catch { texts.set(b.roleFile, ''); } }
    const head = texts.get(b.roleFile).split('\n').find(l => l.startsWith('## ') && new RegExp(`· id ${escRe(String(b.id))}(\\s|$)`).test(l));
    if (!head) continue;
    const m = /· task #(\S+)/.exec(head);
    if (!m || m[1] !== want) continue;
    try { const a = queueAck(role, b.id, { root: r }); if (!a || a.ok !== false) done.push(b.id); } catch {}
  }
  return done;
}

/** Extend peekQueueDepth with unacked counts. */
export function peekQueueDepthWithAcks(role, opts = {}) {
  const d = peekQueueDepth(role, opts);
  const u = getUnacked(role, opts);
  return { ...d, unacked: u.total, unackedDay: u.recent, oldestUnacked: u.oldest, everAcked: u.acked > 0, unackedBlocks: u.blocks.slice(0, 20) };
}

/**
 * Every role's queue depth in one call, cross-referenced with presence
 * (core.mjs's fleet registry) so a brief can show "N queued for role X, agent
 * last-seen T" — visibility into delivery without screen-scraping to check who
 * is even listening. Roles are discovered from queue FILENAMES: a role only
 * shows up once something has been sent to it at least once. Rows with nothing
 * pending and no known presence are dropped — this augments hub_brief's recent-
 * attention view, not a permanent roster (that's hub_presence).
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
  try {
    const mx = path.join(r, '.mxstate');
    const files = fs.readdirSync(mx).filter(f => f.endsWith('.offset'));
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
  } catch {}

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
  }).filter(s => s.pending > 0 || s.lastSeen);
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
  try { files = fs.readdirSync(path.join(r, 'queues')).filter(f => re.test(f)); } catch { return false; }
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
    try { text = fs.readFileSync(full, 'utf8'); } catch {}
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
    return { file: f, role, node, bytes, messages: heads.length, newest, ageDays, read, lastSeen, isOwner,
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
    try { names = fs.readdirSync(dir).filter(x => x.endsWith('.queue.md.offset')); } catch { return; }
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

  const byRole = new Map();
  for (const { file: f, role: rl, node } of shards) {
    if (role && rl !== role) continue;
    if (!marksByRole.has(rl)) marksByRole.set(rl, readMarks(qdir, rl));
    const marks = marksByRole.get(rl);
    const full = path.join(qdir, f);
    let buf = Buffer.alloc(0);
    try { buf = fs.readFileSync(full); } catch {}
    const offFile = path.join(stateDir, `${f}.offset`);
    const cursor = fs.existsSync(offFile) ? Math.min(Math.max(0, readCursor(offFile).off), buf.length) : null;
    const pos = readPosition(full, buf.length, cursor, marksFor(marks, f), buf);
    const total = countHeads(buf.toString('utf8'));
    const delivered = countHeads(buf.subarray(0, pos.off).toString('utf8'));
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
    agg.total += total; agg.delivered += delivered; agg.pending += total - delivered;
    agg.files.push({ file: f, node, total, delivered, pending: total - delivered, bytes: buf.length,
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
  const marksByRole = new Map();
  const out = [], byText = new Map(), owner = ownerPolicy();
  for (const { file: f, role: rl, node } of listShards(qdir).sort((a, b) => (a.file < b.file ? -1 : 1))) {
    if (!want.has(rl)) continue;
    const full = path.join(qdir, f);
    let buf; try { buf = fs.readFileSync(full); } catch { continue; }
    const text = buf.toString('utf8');
    let readChars = null;
    if (!fanout.has(rl) || as) {
      if (!marksByRole.has(rl)) marksByRole.set(rl, readMarks(qdir, rl));
      const offFile = path.join(fanout.has(rl) ? stateDir : path.join(r, '.qstate'), `${f}.offset`);
      const cursor = fs.existsSync(offFile) ? Math.min(Math.max(0, readCursor(offFile).off), buf.length) : null;
      const pos = readPosition(full, buf.length, cursor, marksFor(marksByRole.get(rl), f, fanout.has(rl) ? as : null), buf);
      readChars = buf.subarray(0, pos.off).toString('utf8').length;
    }
    for (const b of blocksIn(text)) {
      if (sinceMs && !(parseTs(b.ts).getTime() >= sinceMs)) continue;
      const pending = readChars == null ? null : b.at >= readChars;
      const nl = text.indexOf('\n', b.at);
      const whole = `${rl}\n${text.slice(b.at, nl === -1 ? undefined : nl)}\n${b.body.trim()}`;
      const seen = byText.get(whole);
      // a copy still past its file's position is still handed out: the block is pending if any copy is
      if (seen) { seen.files.push(f); if (pending === true || seen.pending === null) seen.pending = pending; continue; }
      const x = { role: rl, node, files: [f], ts: b.ts, from: b.from, id: b.id, task: b.task, pending, text: b.body.trim() };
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
  try { tasks = new Map(loadTasks().tasks.map(t => [String(t.id), t])); } catch {}
  let owners = new Set();
  try { owners = new Set(ownerPolicy().roles); } catch {}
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

/* ── Subscriber namespaces that nobody reads with any more ──
 *
 * Every per-reader cursor namespace (.qstate/<subscriber>/, and taps under __watchall__/) lived
 * forever, and a dead one read as a reader "behind" in `hub queue status` indistinguishable from a
 * live one (task maple-99). Liveness is observable: a waiting reader rewrites its .waiter
 * marker every poll and its offsets on every delivery, so the newest mtime inside the namespace is
 * its last sign of life. Idle past `days` = retired — MOVED to .qstate/_archive/, never deleted, so a
 * reader that comes back after a long absence can be restored by moving the directory back. */
export function subscriberNamespaces({ root, days = 7 } = {}) {
  const r = root ?? resolveQueueRoot();
  const st = path.join(r, '.qstate');
  const nowMs = Date.now();
  const out = [];
  const scan = (dir, tap) => {
    for (const name of subscriberDirs(dir)) {
      const full = path.join(dir, name);
      let newest = 0;
      try { for (const f of fs.readdirSync(full)) { try { newest = Math.max(newest, fs.statSync(path.join(full, f)).mtimeMs); } catch {} } } catch {}
      if (!newest) { try { newest = fs.statSync(full).mtimeMs; } catch {} }
      const ageDays = Math.floor((nowMs - newest) / 86400000);
      out.push({ name, tap, dir: full, lastActive: newest ? new Date(newest).toISOString().slice(0, 16).replace('T', ' ') : null,
        ageDays, stale: ageDays >= days });
    }
  };
  scan(st, false);
  scan(path.join(st, '__watchall__'), true);
  return out.sort((a, b) => b.ageDays - a.ageDays);
}

/* One namespace into .qstate/_archive/ (a tap's into _archive/__watchall__/), under a numbered name
 * when that one is taken. Throws when it cannot be moved. */
function archiveNamespace(r, ns) {
  const destDir = path.join(r, '.qstate', NS_ARCHIVE, ...(ns.tap ? ['__watchall__'] : []));
  fs.mkdirSync(destDir, { recursive: true });
  let dest = path.join(destDir, ns.name);
  for (let n = 2; fs.existsSync(dest); n++) dest = path.join(destDir, `${ns.name}.${n}`);
  fs.renameSync(ns.dir, dest);
}

/** Move stale namespaces into .qstate/_archive/ (taps into _archive/__watchall__/). */
export function archiveStaleSubscribers({ root, days = 7 } = {}) {
  const r = root ?? resolveQueueRoot();
  const moved = [], failed = [];
  for (const ns of subscriberNamespaces({ root: r, days }).filter(n => n.stale)) {
    try { archiveNamespace(r, ns); moved.push((ns.tap ? '__watchall__/' : '') + ns.name); } catch { failed.push(ns.name); }
  }
  return { moved, failed };
}

/**
 * Archive the ghost queues. Dry by default — prints what it WOULD move, so the first run is
 * always safe to type. `apply` moves them into queues/archive/, never unlinks.
 *
 * @param {{ root?: string, days?: number, apply?: boolean }} options
 */
/* Which ghosts THIS node may move: shardHold in core (its own shards and writerless ones, never
 * another live node's, never an empty file). The others are listed as `held`, with the reason. */
export function runQueueGc({ root, days = 30, apply = false, subscriberDays = 7 } = {}) {
  const r = root ?? resolveQueueRoot();
  const inv = queueInventory({ root: r, days });
  const live = liveMeshNodes({ root: r, days: Math.max(days, 30) });
  const why = (x) => shardHold(x.node, x.messages, live);
  const held = inv.filter(x => x.ghost && why(x)).map(x => ({ ...x, why: why(x) }));
  const ghosts = inv.filter(x => x.ghost && !why(x));
  // Report what the age threshold is holding back, never just what it caught: in this hub 42
  // of 43 files had never been consumed but only 5 were older than the default 30 days, and a
  // bare "5 ghosts" would read as "the other 38 are fine".
  const neverRead = inv.filter(x => !x.read && !x.lastSeen && !x.isOwner).length;
  // Reader namespaces are the other thing a queue leaves behind, on a much shorter clock: a
  // subscriber idle for a week is gone, while a queue file idle for a week may just be quiet.
  const staleSubscribers = subscriberNamespaces({ root: r, days: subscriberDays }).filter(n => n.stale);
  if (!apply) return { apply: false, days, count: ghosts.length, ghosts, held, live: inv.length - ghosts.length - held.length, neverRead, total: inv.length,
    subscriberDays, staleSubscribers };
  const subs = archiveStaleSubscribers({ root: r, days: subscriberDays });
  const dir = path.join(r, 'queues', 'archive');
  const moved = [], failed = [];
  for (const g of ghosts) {
    try { archiveQueueFile(r, g.file); moved.push(g.file); } catch { failed.push(g.file); }
  }
  return { apply: true, days, count: ghosts.length, moved, failed, archive: dir, ghosts, held,
    subscriberDays, staleSubscribers, subscribersArchived: subs.moved, subscribersFailed: subs.failed };
}

/* ── What a dead reader leaves behind ──
 *
 * Three things, all on this node, each judged by asking the kernel or the filesystem, never by age:
 *
 *   - a waiter marker (.qstate/<role>.waiter, a subscriber's, a tap's `waiter`) whose pid is gone.
 *     Since 0.9.20 it blocks nothing: the next waiter on that cursor clears it, and only a live,
 *     fresh marker counts as a competitor. Tools outside hubd still read it as a stuck queue, and
 *     cleared it themselves by parsing the marker in shell; a fleet's did, and once took a date's
 *     digits for the pid, which made every live marker look dead. This is the one place to do it.
 *   - a reader namespace named after a process, p-<pid>-<start>, whose process is gone. No later
 *     process gets that name, the start time is in it, so nothing reads with that cursor again.
 *     `hub queue gc` retires it after a week idle; this moves it now, to the same .qstate/_archive/.
 *   - a cursor this node cannot write. That one does stop delivery (QueueStalled), and it is not
 *     hubd's to fix: the file belongs to another user. It is listed with the remedy.
 *
 * Asked on another node, the answer is that node's: .qstate never leaves the node it is on. */
const markerPid = (raw) => {
  try { const j = JSON.parse(raw); if (Number.isInteger(j?.pid)) return { pid: j.pid, since: j.since || null }; } catch {}
  const m = /^\s*(\d+)\s*$/.exec(raw);   // a bare pid, as no hubd writes now
  return m ? { pid: Number(m[1]), since: null } : null;
};

export function runQueueRepair({ root, apply = false } = {}) {
  const r = root ?? resolveQueueRoot();
  const st = path.join(r, '.qstate'), taps = path.join(st, '__watchall__');
  const rel = (p) => path.relative(r, p);
  const spaces = [{ dir: st, name: null, tap: false }, { dir: taps, name: null, tap: true },
    ...subscriberDirs(st).map(name => ({ dir: path.join(st, name), name, tap: false })),
    ...subscriberDirs(taps).map(name => ({ dir: path.join(taps, name), name, tap: true }))];
  const waiters = [], unreadable = [], namespaces = [];
  for (const sp of spaces) {
    let names = []; try { names = fs.readdirSync(sp.dir); } catch {}
    for (const n of names.filter(n => n === 'waiter' || n.endsWith('.waiter'))) {
      const file = path.join(sp.dir, n);
      let raw = ''; try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const w = markerPid(raw);
      if (!w) { unreadable.push({ marker: rel(file) }); continue; }
      if (w.pid !== process.pid && !pidAlive(w.pid)) waiters.push({ marker: rel(file), pid: w.pid, since: w.since, file });
    }
    const p = sp.name && /^p-(\d+)(?:-|$)/.exec(sp.name);
    if (p && !pidAlive(Number(p[1]))) namespaces.push({ name: sp.name, tap: sp.tap, pid: Number(p[1]), dir: sp.dir });
  }
  const files = listShards(path.join(r, 'queues')).map(s => s.file);
  const stalls = [];
  for (const sp of spaces) if (fs.existsSync(sp.dir) || sp.dir === st)
    for (const s of cursorStalls(sp.dir, files)) stalls.push({ file: rel(s.file), code: s.code });
  if (apply) {
    for (const w of waiters) {
      // Removed only while it still names the same dead pid: a waiter may have just taken it over,
      // and one that did, or cleared it, settled it already.
      try {
        if (markerPid(fs.readFileSync(w.file, 'utf8'))?.pid === w.pid) { fs.unlinkSync(w.file); w.removed = true; }
        else w.settled = true;
      } catch (e) { if (e.code === 'ENOENT') w.settled = true; else w.error = e.code || String(e.message); }
    }
    for (const ns of namespaces) {
      try { archiveNamespace(r, ns); ns.moved = true; } catch (e) { ns.moved = false; ns.error = e.code || String(e.message); }
    }
  }
  const out = (x) => { const { file, dir, ...rest } = x; return rest; };
  return { apply, waiters: waiters.map(out), namespaces: namespaces.map(out), unreadable, stalls };
}

/* ── One message said many times, folded in place ──
 *
 * `queue wait` hands a backlog out in order, so a sender caught in a loop buries every real order
 * under copies of one message. Measured on a fleet node: two workers' queues at 4478 and 5197
 * blocks, 197 of the last 200 one empty nudge, sent by a shell loop every forty seconds for two
 * days about a task closed long before. The workers could not reach their next order, and it read
 * as a dead harness. The fleet cleaned it up from outside: moved the file away, dropped its cursor,
 * sent the survivors again under a new sender. This does it where the cursors are.
 *
 * A flood is one text said `min` times or more about the same task: one text for two tasks is two
 * messages. Each flood keeps its newest copy, the one a reader would act on last, and every copy
 * whose header is some reader's watermark, so no cursor loses its place: this node's own, each
 * subscriber's and tap's, and the read mark of every node. Everything else stays byte for byte,
 * a text said fewer than `min` times included. Blocks are cut where a cursor cuts them, at a
 * whole header line (BLOCK_HEAD).
 *
 * Only a shard this node may rewrite (shardHold: its own, or one no live node writes), and only
 * when no cursor here lacks a watermark: one written before watermarks has nothing to find its
 * place by in a shorter file, and would hand the whole file out again. The dropped copies go to
 * queues/archive/<shard>.folded-<time>.md, a name no reader takes for a queue. */
export const FLOOD_MIN = 5;

function foldPlan(text, keep, min) {
  const heads = [...text.matchAll(new RegExp(BLOCK_HEAD.source, 'gm'))];
  const blocks = heads.map((m, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
    const body = text.slice(m.index + m[0].length, end).replace(/\r\n?/g, '\n').trim();
    const task = / · task #([^\n]+)$/.exec(m[0]);
    return { at: m.index, end, head: m[0], body, key: `${task ? task[1].trim() : ''}\n${body}` };
  });
  const groups = new Map();
  blocks.forEach((b, i) => { let g = groups.get(b.key); if (!g) groups.set(b.key, g = []); g.push(i); });
  const floods = [...groups.values()].filter(g => g.length >= min).sort((a, b) => b.length - a.length);
  const drop = new Set();
  let anchored = 0;
  for (const g of floods) for (const i of g.slice(0, -1)) { if (keep.has(blocks[i].head)) anchored++; else drop.add(i); }
  return { blocks, groups: groups.size, floods, drop, anchored };
}

/* The text without the dropped blocks. Every block but the last ends with the blank line before
 * the next header, so when the last one goes, the file keeps the ending it had. */
function foldText(text, { blocks, drop }) {
  let out = text.slice(0, blocks[0].at);
  blocks.forEach((b, i) => { if (!drop.has(i)) out += text.slice(b.at, b.end); });
  return drop.has(blocks.length - 1) ? out.replace(/\n*$/, /\n*$/.exec(text)[0]) : out;
}

/* Every cursor this node keeps on queue file `f`: the shared one, each subscriber's, the taps'. */
function localCursors(stateDir, f) {
  const out = [];
  const at = (dir) => { const p = path.join(dir, `${f}.offset`); if (fs.existsSync(p)) out.push({ file: p, ...readCursor(p) }); };
  const taps = path.join(stateDir, '__watchall__');
  at(stateDir); at(taps);
  for (const d of subscriberDirs(stateDir)) at(path.join(stateDir, d));
  for (const d of subscriberDirs(taps)) at(path.join(taps, d));
  return out;
}

function watermarks(cursors, marks, f) {
  const keep = new Set(cursors.map(c => c.mark).filter(Boolean));
  for (const m of marks) for (const slot of [m.files, ...Object.values(m.subs)]) if (slot[f]?.mark) keep.add(slot[f].mark);
  return keep;
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/* Rewrites one shard, under this node's shared cursor lock so no reader here drains it halfway.
 * A send takes no lock (an append is atomic), so the file is checked unchanged just before the
 * rename, and an append that opened the old file in that last moment is carried over after it. */
function foldShard(r, role, f, min) {
  const qdir = path.join(r, 'queues'), stateDir = path.join(r, '.qstate');
  const full = path.join(qdir, f), shared = path.join(stateDir, `${f}.offset`);
  const tmp = `${full}.fold.${process.pid}`;
  return withLock(shared, () => {
    const fd = fs.openSync(full, 'r');
    try {
      const st = fs.fstatSync(fd);
      const buf = Buffer.alloc(st.size);
      for (let got = 0; got < st.size;) { const n = fs.readSync(fd, buf, got, st.size - got, got); if (!n) break; got += n; }
      const text = buf.toString('utf8');
      const cursors = localCursors(stateDir, f);
      const plan = foldPlan(text, watermarks(cursors, readMarks(qdir, role), f), min);
      if (!plan.drop.size) return { dropped: 0 };
      const out = foldText(text, plan);
      const adir = path.join(qdir, 'archive');
      fs.mkdirSync(adir, { recursive: true });
      const base = f.replace(/\.queue\.md$/, '') + '.folded-' + now().replace(/[-: ]/g, '').replace(/^(\d{8})/, '$1-');
      let dest = path.join(adir, base + '.md');
      for (let n = 2; fs.existsSync(dest); n++) dest = path.join(adir, `${base}.${n}.md`);
      fs.writeFileSync(dest, [...plan.drop].sort((a, b) => a - b).map(i => text.slice(plan.blocks[i].at, plan.blocks[i].end)).join(''), 'utf8');
      shareMode(dest);
      fs.writeFileSync(tmp, out, 'utf8');
      try { fs.chmodSync(tmp, st.mode & 0o777); } catch {}
      const cur = fs.statSync(full);
      if (cur.ino !== st.ino || cur.size !== st.size) {
        fs.unlinkSync(dest);
        return { dropped: 0, skipped: 'the file changed while it was read: run it again' };
      }
      fs.renameSync(tmp, full);
      shareMode(full);
      for (let size = st.size, k = 0; k < 3; k++) {
        if (k) pause(25);
        const late = fs.fstatSync(fd).size;
        if (late <= size) continue;
        const extra = Buffer.alloc(late - size);
        fs.readSync(fd, extra, 0, late - size, size);
        fs.appendFileSync(full, extra);
        size = late;
      }
      // This node's cursors follow their watermarks now; another node's do on its next read.
      let moved = 0;
      for (const c of cursors) {
        const end = c.mark ? blockEndAt(out, c.mark) : -1;
        const off = end === -1 ? null : Buffer.byteLength(out.slice(0, end), 'utf8');
        if (off == null || off === c.off) continue;
        const move = () => { if (readCursor(c.file).mark === c.mark) { writeCursor(c.file, off, c.mark); moved++; } };
        try { if (c.file === shared) move(); else withLock(c.file, move); } catch {}
      }
      return { dropped: plan.drop.size, archive: path.relative(r, dest), cursorsMoved: moved,
        bytesBefore: st.size, bytesAfter: Buffer.byteLength(out, 'utf8') };
    } finally {
      fs.closeSync(fd);
      try { fs.unlinkSync(tmp); } catch {}
    }
  });
}

export function runQueueDedupe(role, { root, min = FLOOD_MIN, apply = false } = {}) {
  assertRole(role);
  if (!Number.isInteger(min) || min < 2) throw new Error('--min must be a whole number, 2 or more');
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues'), stateDir = path.join(r, '.qstate');
  const marks = readMarks(qdir, role);
  const live = liveMeshNodes({ root: r, days: 30 });
  const files = [];
  for (const s of listShards(qdir).filter(x => x.role === role)) {
    let text; try { text = fs.readFileSync(path.join(qdir, s.file), 'utf8'); } catch { continue; }
    const cursors = localCursors(stateDir, s.file);
    const plan = foldPlan(text, watermarks(cursors, marks, s.file), min);
    const row = { file: s.file, node: s.node, blocks: plan.blocks.length, unique: plan.groups, floods: plan.floods.length,
      repeats: plan.floods.reduce((n, g) => n + g.length, 0), drop: plan.drop.size, anchored: plan.anchored,
      top: plan.floods.slice(0, 5).map(g => { const b = plan.blocks[g[g.length - 1]]; return { count: g.length, head: b.head, text: b.body.split('\n').join(' ').slice(0, 60) }; }) };
    if (plan.drop.size) {
      row.held = shardHold(s.node, plan.blocks.length, live, 'rewrites it (hub queue dedupe there)') ||
        (cursors.some(c => c.off > 0 && !c.mark) ? 'a cursor here has no watermark: in a shorter file it would hand everything out again' : null);
      if (apply && !row.held) Object.assign(row, foldShard(r, role, s.file, min));
    }
    files.push(row);
  }
  return { role, min, apply, files };
}

/**
 * Roll up the owner-role rows from queueSummaryForBrief into the single line
 * task #159 asks for: "N buttons waiting (oldest X days)". A "button" is a
 * pending message in a HUMAN-owner's queue (HUB/owner-roles.json) — a decision
 * only OWNER can make, packaged by an agent down to a <=30s call (see AGENTS.md's
 * "prep vs button" split). Pure function over already-computed rows — no I/O.
 *
 * @param {Array<{ role: string, pending: number, oldestWaiting: string|null, isButton: boolean, ageDays: number|null }>} rows
 * @returns {{ count: number, oldestDays: number|null, items: Array }}
 */
/* ── What is actually waiting, not how many bytes ──
 *
 * buttonsSummary answers "6 waiting, oldest 61 days". That number was right and useless: the
 * items it counted had been sitting since 2026-07-10, and finding out WHAT they were meant opening
 * the queue file and scrolling past two months of blocks, which is precisely the friction that let
 * them rot in the first place. A count tells the owner that they are behind. A list lets them
 * answer one and be done.
 *
 * So: one row per pending block, with its age, its sender, and its first line — the line every
 * sender in this hub already uses as the subject ("BUTTON (#195, <=30s): publish @bzdos/hubd?").
 * Nothing new is asked of senders and no format is enforced; the convention that already exists is
 * simply read.
 *
 * WHAT THIS DOES NOT DO. The spec around it wanted every owner item to carry `proposal` and
 * `default_on_silence`, with hub_queue_send REFUSING items that lack them and a sweep inside
 * hub_brief EXECUTING the default once an expiry passed — hibernate, kill, defer. That half is
 * refused, and not on grounds of effort:
 *
 *   - Executing a default on silence is hubd deciding the owner's work for them because they did
 *     not answer fast enough. Silence is not consent, and an engine that reads it as consent is
 *     worse than a queue that grows. The owner's own law on buttons says a default must never be
 *     an outward action taken in their name; killing their task is inward, which makes it easier
 *     to justify and no more theirs.
 *   - A hard refusal in queueSend breaks every existing sender in the fleet at once, to enforce a
 *     field shape that has never been written down anywhere the senders can read.
 *
 * What survives is the honest part: make the queue legible, then let the person decide. Age is
 * reported so an unanswered item is visibly a decision being deferred — which is the thing the
 * spec was really after — without anything pretending to have made it.
 *
 * Pure read: no cursor is moved, nothing is delivered. Reading a queue to LOOK at it must not
 * consume it (that is a bug this project has already had) — the offsets are untouched.
 *
 * @param {{ root?: string, roles?: string[], limit?: number, subjectChars?: number }} options
 * @returns {Array<{role,file,ts,from,task,ageDays,subject}>} oldest first
 */
export function ownerQueueItems({ root, roles, limit = 20, subjectChars = 100 } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const stateDir = path.join(r, '.qstate');
  const want = new Set(roles && roles.length ? roles : ownerRoles());
  if (!want.size) return [];
  const out = [];
  for (const { file: f, role } of listShards(qdir)) {
    if (!want.has(role)) continue;
    const { off } = readCursor(path.join(stateDir, `${f}.offset`));
    let text;
    try {
      const size = fs.statSync(path.join(qdir, f)).size;
      if (size <= off) continue;
      text = readTail(path.join(qdir, f), off, size);
    } catch { continue; }

    // The full header, block id included: without the id every block written since ids exist
    // matched nothing here, and the owner's list went empty while the count said there was work.
    for (const h of blocksIn(text)) {
      const subject = h.body.split('\n').map(l => l.trim()).find(Boolean) || '';
      const ms = parseTs(h.ts).getTime();
      out.push({
        role, file: f, ts: h.ts, from: h.from, task: h.task,
        ageDays: Number.isFinite(ms) ? Math.floor((Date.now() - ms) / 86400000) : null,
        subject: subject.length > subjectChars ? subject.slice(0, subjectChars) + '…' : subject,
      });
    }
  }
  out.sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : 0));   // oldest first: that is the queue
  return limit > 0 ? out.slice(0, limit) : out;
}

/**
 * Blocks written inside a time window, across every host's file for a role — read-only, no cursor
 * involved, so it answers "what was said" rather than "what is unread here". `to` restricts by the
 * role a file belongs to, `from` by the sender. Only the tail of each file is read: a window of
 * days never needs a file's whole history, and some role files run to hundreds of kilobytes.
 *
 * @returns {Array<{role,node,ts,from,id,task,subject,text}>} oldest first
 */
export function recentBlocks({ root, to, from, sinceMs = 0, tailBytes = 262144, subjectChars = 160, textChars = 1200 } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const toSet = to ? new Set(to) : null;
  const fromSet = from ? new Set(from) : null;
  const out = [];
  for (const { file: f, role, node } of listShards(qdir)) {
    if (toSet && !toSet.has(role)) continue;
    let text;
    try {
      const file = path.join(qdir, f);
      const size = fs.statSync(file).size;
      if (!size) continue;
      text = readTail(file, Math.max(0, size - tailBytes), size);
    } catch { continue; }
    for (const h of blocksIn(text)) {
      const ms = parseTs(h.ts).getTime();
      if (!(ms >= sinceMs)) continue;
      if (fromSet && !fromSet.has(h.from)) continue;
      const b = h.body.trim();
      const subject = b.split('\n').map(l => l.trim()).find(Boolean) || '';
      out.push({ role, node, ts: h.ts, from: h.from, id: h.id, task: h.task,
        subject: subject.length > subjectChars ? subject.slice(0, subjectChars) + '…' : subject,
        text: b.length > textChars ? b.slice(0, textChars) + '…' : b });
    }
  }
  out.sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : 0));
  return out;
}

export function buttonsSummary(rows) {
  // A fanout role carries pending:null (per-reader cursors, see queueSummaryForBrief),
  // so `pending > 0` also keeps a broadcast owner role out of the rollup — the count
  // would otherwise never clear.
  const items = (rows || []).filter(r => r.isButton && r.pending > 0);
  const count = items.reduce((n, r) => n + r.pending, 0);
  const oldestDays = items.length ? Math.max(...items.map(r => r.ageDays ?? 0)) : null;
  return { count, oldestDays, items };
}

/* ── What the CLI and the MCP server both answer ── */

/** hub brief: the engine's brief plus what only this module can read (core cannot import it). */
export function briefWithQueues({ root, ...a } = {}) {
  const r = root ?? resolveQueueRoot();
  const queues = queueSummaryForBrief({ root: r });
  // `queues` goes into runBrief as well: the audit rides on the brief (runReview), and its
  // stale-button check needs the rows.
  const b = runBrief({ ...a, queues });
  return {
    ...b, queues, buttons: buttonsSummary(queues),
    // Queue DEPTH says how much is pending; it cannot say whether replication is converging, and a
    // quiet queue reads exactly like a stopped transport. Both transports leave an observable
    // artefact, so both ages are reported — see transportHealth() and docs/interop.md -> Transport.
    transport: transportHealth({ root: r }),
    // Two different waits, deliberately apart: a package addressed to the owner and not yet
    // answered, vs a decision on the board that only the owner may move.
    buttonItems: ownerQueueItems({ root: r }),
    ownerWaiting: ownerWaiting(b.tasksOpen),
  };
}

/** queueSend, and what the sender needs to know about it: whether the task it names exists, and
 *  what now waits in the role's queue. The task ref is checked but never refuses the send: the
 *  message is the urgent thing, a mistyped id a warning the caller can act on at once.
 *  A ref that names one task is written into the header as that task's whole id: "task #442"
 *  meant a task of this node to its sender, and to every reader that matched ids whole, none. */
/* Forwarding a block. A message meant for another role was passed on retold, and what the retelling
 * left out did not arrive: the first point of a letter to the orchestrator for another track's head
 * never reached that head, which was still looking for the answer three hours on. A forward sends
 * the block whole, its body byte for byte, under one line that says who forwarded it, from which
 * queue, its first sender and id; the task it named goes with it. The target is checked like any
 * send: a queue with no reader is refused. */
export function queueForward(id, toRole, { from, root, newReader = false, note, remote = false, ownerClass } = {}) {
  const blockId = idOf(id);
  if (typeof blockId === 'number' ? !(Number.isInteger(blockId) && blockId >= 1) : !ID_FULL.test(blockId))
    throw new Error(`block id is the "· id" of the block's header, as "pine-12", got ${JSON.stringify(id)}`);
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  let files = [];
  try { files = fs.readdirSync(qdir).filter(f => f.endsWith('.queue.md')); } catch {}
  const hits = [];
  for (const f of files) {
    let text = ''; try { text = fs.readFileSync(path.join(qdir, f), 'utf8'); } catch { continue; }
    for (const b of blocksIn(text)) if (b.id === blockId) hits.push({ file: f, role: SHARD_RE.exec(f)[1], ...b });
  }
  if (!hits.length) throw new Error(`no block ${blockId} in any queue of this hub; hub queue list <role> shows the ids`);
  const roles = [...new Set(hits.map(h => h.role))];
  if (roles.length > 1) throw new Error(`block ${blockId} is in the queues of ${roles.join(', ')}; this should not happen, forward by hand`);
  const b = hits[0];
  const extra = note ? String(note).replace(/\s+/g, ' ').trim() : '';
  const mark = `FORWARDED by ${requireAuthor(from, 'from')} from queue ${b.role} · first sent ${b.ts} by ${b.from} · id ${blockId}` + (extra ? ` · ${extra}` : '');
  const body = b.body.replace(/^\n+/, '').replace(/\s+$/, '');
  return { forwarded: blockId, fromQueue: b.role,
    ...queueSendChecked(toRole, mark + "\n" + body, { from, root: r, task: b.task || undefined, newReader, remote, ownerClass }) };
}

/* A queue nobody reads is a file that grows. A Claude session had a hook that refused such a send;
 * every other client sent into it in silence, and orders sat there for days. So hubd refuses it
 * itself, when it has no sign of a reader: no session of the role is alive, the role is not on
 * record, and either no node ever read any of its files, or the last read anywhere is older than
 * the stale limit (rules.json laws['queue-reader-stale'].days, 7 by default). The second case is a
 * reader that stopped: a head signed its orders "from=orchestrator", a name it never read, and a
 * reserve head answered that name for ten days, a finished patch and verdicts among the blocks.
 * A role that is about to start is sent to with newReader. The owner's queue, a declared broadcast
 * and a role in limits.json queue.exempt are never refused. */
export const READER_STALE_DAYS = 7;
export function readerStaleDays() {
  let v; try { v = Number((rulesConfig().laws['queue-reader-stale'] || {}).days); } catch {}
  return v > 0 ? v : READER_STALE_DAYS;
}

/** When any node last read this role's queue, as ms, or null: the read marks every reader
 *  publishes, the ack ledgers every node appends to, and this node's own cursors. */
export function queueLastRead(role, { root } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues'), st = path.join(r, '.qstate');
  let last = null;
  const seen = (ms) => { if (Number.isFinite(ms) && (last == null || ms > last)) last = ms; };
  try { for (const w of whereRead(role, { root: r })) if (w.at) seen(parseTs(w.at).getTime()); } catch {}
  let names = [];
  try { names = fs.readdirSync(qdir); } catch {}
  const esc = escRe(role);
  for (const f of names.filter(n => new RegExp(`^${esc}(\\.[^.]+)?\\.acks$`).test(n))) {
    try {
      const fd = fs.openSync(path.join(qdir, f), 'r'); const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4096); const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
      for (const l of buf.toString('utf8').split('\n')) { try { const j = JSON.parse(l); if (j && j.ts) seen(parseTs(j.ts).getTime()); } catch {} }
    } catch {}
  }
  for (const f of names.filter(n => roleFileRe(role).test(n))) {
    for (const d of ['', ...subscriberDirs(st)]) { try { seen(fs.statSync(path.join(st, d, `${f}.offset`)).mtimeMs); } catch {} }
  }
  return last;
}

/** Why this role's queue has no reader, or null when it has one: { never: true } or
 *  { lastRead: 'YYYY-MM-DD HH:MM', days }. */
export function queueReaderGone(role, { root, nowMs = Date.now() } = {}) {
  const r = root ?? resolveQueueRoot();
  const name = String(role || '');
  if (name === 'owner' || ownerRoles().includes(name)) return null;   // a person reads it, on their own time
  try { if (subscriberRoles(r).includes(name)) return null; } catch {}
  try { if (queueLimits().exempt.includes(name)) return null; } catch {}
  // a team with no role cards has nothing to tell a typo from a role not started yet: its first sends
  // (a tutorial, a new hub) go through as before; the check is for a team that keeps its roles on record.
  // A card says the name is a role, not that anything reads it: it lets a role that was never read take
  // its first blocks (it is about to start), but a queue its role stopped reading is not read because a
  // card says live. A card written once as a stub, with no status, kept a queue unread for three months
  // taking orders; a head's card said live 53 days after its last read, 47 blocks deep.
  let onRecord = false;
  try { const reg = roleRegistry(); if (!reg.size) return null; onRecord = reg.has(name) && reg.get(name).status !== 'off' && reg.get(name).status !== 'retired'; } catch {}
  // a session of the role alive now: a record from September of a session long gone is no reader
  try { if (loadPresence().some(p => (p.role === name || p.agent === name) && (p.alive ?? presenceAlive(p, nowMs)))) return null; } catch {}
  const last = queueLastRead(name, { root: r });
  if (last == null) {
    if (onRecord) return null;   // a role on record that never read: its first session is to come
    let files = [];
    try { files = fs.readdirSync(path.join(r, 'queues')).filter(f => roleFileRe(name).test(f)); } catch {}
    if (files.some(f => fileEverRead(r, f))) return null;   // read, from before any time was kept
    return { never: true };
  }
  const days = readerStaleDays();
  if (nowMs - last < days * 86400000) return null;
  return { lastRead: new Date(last).toISOString().slice(0, 16).replace('T', ' '), days, onRecord };
}
export const queueHasNoReader = (role, opts) => !!queueReaderGone(role, opts);

function noReaderError(role, gone) {
  const why = gone.never
    ? 'no node has ever read it, no session of it is present, and it is no role on record'
    : `it was last read ${gone.lastRead} (over ${gone.days} days ago) and no session of it is alive` +
      (gone.onRecord ? ` (its role card says it runs; if it does not, switch it off: hub role off ${role} --heir <role> --why "<word>")` : ', and it is no role on record');
  const e = new Error(`queue "${role}" has no reader: ${why} — the message would sit in a file nobody reads. ` +
    `A reply goes to the queue of the role that reads it, not to the name a message was signed with (from=). ` +
    `Check the name (hub queue status lists the roles that are read; a role is <function>, e.g. "relay-dev"). ` +
    `For a role whose first session is about to start, send with --new-reader (MCP new_reader: true).`);
  e.code = 'no-reader';
  return e;
}

/* A message about a task points at it; the task holds the text (task 387: 20 thousand queue messages
 * a day, most of them the task's text again, in full, to each reader). */
export const TASK_MSG_MAX = 600;

/* A send that replaces the sender's own earlier blocks (`replaces`: their ids) names them before
 * anything is written, so a refusal leaves the queue as it was. Each id must be a block of THIS
 * role's queue, and written by the sender: a head cancels its own orders, not another's. Returns
 * `{ ids, pending }`: every block named, as its header spells the id, and those of them still
 * unacked. One already acked is no error, and nothing is done for it; the new block still names it,
 * because a reader acks an order as it takes it and may be at work on it. A block whose text was
 * purged but whose ack log still names it counts as acked.
 *
 * The refusals carry a code: `bad-id` (not a block id), `no-such-block`, `ambiguous` (a bare number
 * that ends several ids), `not-yours` (another sender's block). */
function replaceTargets(role, replaces, sender, root) {
  const refuse = (code, msg) => Object.assign(new Error(msg), { code });
  const given = (Array.isArray(replaces) ? replaces : [replaces]).map(x => String(x ?? '').trim().replace(/^#/, '')).filter(Boolean);
  const qdir = path.join(root, 'queues');
  const fileRe = roleFileRe(role);
  let files = []; try { files = fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch {}
  const held = [];                 // every block of the role's queue: { file, block }
  const ackedIn = new Map();       // file -> ids with an "acked" line
  const ackedAny = new Set();
  for (const f of files) {
    let text = ''; try { text = fs.readFileSync(path.join(qdir, f), 'utf8'); } catch {}
    for (const block of blocksIn(text)) if (block.id != null) held.push({ file: f, block });
    const acked = new Set(readAcks(acksPath(path.join(qdir, f))).filter(a => a.status === 'acked').map(a => idOf(a.id)));
    ackedIn.set(f, acked);
    for (const x of acked) ackedAny.add(x);
  }
  const ids = [], pending = [];
  for (const raw of given) {
    let id = idOf(raw);
    if (typeof id === 'number' ? !(Number.isInteger(id) && id >= 1) : !ID_FULL.test(id))
      throw refuse('bad-id', `replaces: ${JSON.stringify(raw)} is no block id; it is the "· id" of a block's header, as "pine-12"`);
    let hits = held.filter(h => h.block.id === id);
    if (!hits.length && typeof id === 'number') {     // a bare number is read as the one id that ends in it, as an ack reads it
      const ends = [...new Set(held.map(h => h.block.id).filter(x => typeof x === 'string' && idN(x) === id))];
      if (ends.length > 1) throw refuse('ambiguous', `replaces: ${id} is ambiguous in ${role}'s queue: ${ends.join(', ')} end in it; name the whole id`);
      if (ends.length === 1) { id = ends[0]; hits = held.filter(h => h.block.id === id); }
    }
    if (!hits.length) {
      if (ackedAny.has(id)) { if (!ids.includes(id)) ids.push(id); continue; }   // purged, and acked
      throw refuse('no-such-block', `replaces: no block ${id} in ${role}'s queue (hub queue list ${role} shows the ids); nothing was sent`);
    }
    const foreign = hits.find(h => h.block.from !== sender);
    if (foreign) throw refuse('not-yours', `replaces: block ${id} in ${role}'s queue was sent by ${foreign.block.from}, not by ${sender}: ` +
      `a send replaces only the sender's own blocks; nothing was sent`);
    if (ids.includes(id)) continue;
    ids.push(id);
    if (!hits.every(h => ackedIn.get(h.file).has(id))) pending.push(id);
  }
  return { ids, pending };
}

/* The sender's earlier orders to `role` about `task` that are still unacked: what a send about a task
 * should say, because a sender that sent three and thought two cancelled has no way to see that the
 * reader will still be handed them (a reader that has not taken a block is handed it, one that took
 * it and died is handed it again, until it is acked). Read from the headers (`from`, `· task #`) and
 * the ack log, never from the text. `skip` holds ids not to name: the block just written, those just
 * replaced. Oldest first. */
function openOrdersAbout(role, sender, tasks, root, skip) {
  const want = new Set(tasks.filter(Boolean).map(t => String(t).trim().replace(/^#/, '')));
  if (!want.size) return [];
  const qdir = path.join(root, 'queues');
  const fileRe = roleFileRe(role);
  let files = []; try { files = fs.readdirSync(qdir).filter(f => fileRe.test(f)); } catch { return []; }
  const out = [];
  for (const f of files) {
    let text = ''; try { text = fs.readFileSync(path.join(qdir, f), 'utf8'); } catch { continue; }
    const mine = blocksIn(text).filter(b => b.id != null && b.from === sender && b.task && !skip.has(b.id)
      && parseTaskRefs('· task #' + b.task).some(t => want.has(t)));
    if (!mine.length) continue;
    const acked = new Set(readAcks(acksPath(path.join(qdir, f))).filter(a => a.status === 'acked').map(a => idOf(a.id)));
    for (const b of mine) if (!acked.has(b.id)) out.push({ id: b.id, at: b.ts });
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : idCompare(a.id, b.id)));
}
export const openOrdersNote = (role, task, open) =>
  `your earlier unacked orders to ${role} on #${task}: ${open.map(o => `${o.id} (${o.at})`).join(', ')} — if this one supersedes them, resend with --replaces or ack them`;

export function queueSendChecked(role, text, { from, root, task, remote = false, newReader = false, replaces, notBefore, ownerClass } = {}) {
  const r = root ?? resolveQueueRoot();
  assertRole(role);   // a name that is no role is refused as such, before anything is said of its reader
  refuseOffRole(role, 'a queue message');   // before --new-reader: a switched-off role is no new reader either
  if (notBefore != null) { notBefore = parseUntil(notBefore); refuseHeldBroadcast(role, r); }   // before anything is written
  if (task != null && task !== '' && String(text ?? '').length > TASK_MSG_MAX)
    throw Object.assign(new Error(`a message about task #${task} is ${String(text).length} characters, ${TASK_MSG_MAX} at most: ` +
      `the task holds the text. Append what is new to the task (hub_task_update, the old text whole and the addition after it), ` +
      `and send ${role} the id with one line of what to do.`), { code: 'too-long' });
  if (!newReader) { const gone = queueReaderGone(role, { root: r }); if (gone) throw noReaderError(role, gone); }
  let taskKnown, asGiven;
  if (task != null && task !== '') {
    const ref = resolveTaskRef(task, loadTasks().tasks, { node: nodeKey(nodeName()) });
    taskKnown = ref.known;
    if (ref.known && ref.id !== String(task).trim()) { asGiven = String(task).trim(); task = ref.id; }
  }
  /* `replaces`: the sender's own earlier blocks this one cancels. They are checked before the write
   * (a refusal leaves nothing behind) and acked after it. The body opens with a line naming them, for
   * a reader that has taken one already and is at work on it: acking cannot reach what is in its hands. */
  const replacing = replaces == null ? null : replaceTargets(role, replaces, requireAuthor(from, 'from'), r);
  if (replacing?.ids.length) {
    const many = replacing.ids.length > 1;
    text = `(replaces ${replacing.ids.join(', ')}: ${many ? 'those orders are' : 'that order is'} cancelled; drop ${many ? 'them' : 'it'}, this one stands)\n\n${String(text ?? '').trim()}`;
  }
  text = forOwner(role, text, { from, cls: ownerClass, task: task === '' ? null : task });
  const { file, id } = queueSendBlock(role, text, { from, root: r, task, notBefore });
  const replaced = [], replaceFailed = [];
  for (const old of replacing?.pending || []) {
    try { queueAck(role, old, { root: r }); replaced.push(old); } catch (e) { replaceFailed.push({ id: old, error: e.message }); }
  }
  const replaceInfo = { ...(notBefore ? { notBefore } : {}), ...(replaced.length ? { replaced } : {}), ...(replaceFailed.length ? { replaceFailed } : {}) };
  /* A send about a task says which of the sender's earlier orders to this role about it are still
   * open, after this write and its replaces: the ones it left standing. Never fatal, and never for a
   * send about no task. */
  const openInfo = (() => {
    try {
      if (task == null || task === '') return {};
      const skip = new Set([id, ...(replacing?.ids || [])]);
      const open = openOrdersAbout(role, String(from).trim(), [task, asGiven], r, skip);
      return open.length ? { openSameTask: open, openSameTaskNote: openOrdersNote(role, task, open) } : {};
    } catch { return {}; }
  })();
  // the sender answering about a task has handled what it was sent about that task
  const repliedAcked = (() => { try { return task != null && task !== '' && from && from !== role ? ackRepliedBlocks(String(from), task, { root: r }) : []; } catch { return []; } })();
  // What is actually WAITING for this role, after the append. "Sent" says the write happened; it
  // never said whether anything is reading, and a sender read it as "delivered" — while four roles
  // sat on a day of undelivered orders. A depth that keeps climbing is the sender's own evidence.
  const depth = (() => { try { return peekQueueDepthWithAcks(role, { root: r }); } catch { return null; } })();
  /* The depth counts this node's cursor and every node's read mark, so a role read on another
   * machine is measured too — as of the last mesh sync. What it cannot see is a reader on a hubd
   * from before read marks: its cursor never leaves its node, and its queue reads as unconsumed from
   * here. Saying "nothing is consuming" about that would be wrong, and a warning that is often wrong
   * is one its reader learns to skip. So: consumed here, or marked as read elsewhere, gets the real
   * warning and says where; neither gets the caveat instead of an accusation. */
  /* A role in limits.json queue.exempt is read by a reader that reads the file itself: it leaves
   * no cursor, mark or ack, so the depth is the file's, not what is unread, and a read mark
   * found for it is stale by construction — a reader that once used hubd and then stopped. Its
   * send is told exactly that, and never that its reader stopped: a reader answering orders
   * every quarter hour was called stopped on each send to it. */
  const unseen = (() => { try { return queueLimits().exempt.includes(role); } catch { return false; } })();
  if (unseen) {
    const Here = remote ? "The server's node" : 'This node';
    const note = !depth || depth.pending <= 1 ? null
      : `${depth.pending} message(s) are in this role's queue file, oldest ${depth.oldestWaiting}. The role is in limits.json queue.exempt: ` +
        `its reader reads the file itself, without hubd's cursor or read marks, so hubd cannot see what it has read. ${Here} cannot tell ` +
        'from this count what is unread or whether the reader runs; ask the reader.';
    return { ...(remote ? {} : { file }), id, ...(taskKnown === undefined ? {} : { task, taskKnown, ...(asGiven ? { taskAsGiven: asGiven } : {}) }),
      ...replaceInfo, ...openInfo,
      ...(depth ? { inFile: depth.pending, readerUnseen: true, ...(note ? { note } : {}) } : {}) };
  }
  const seenHere = (() => { try { return everConsumedHere(role, { root: r }); } catch { return false; } })();
  const readOn = seenHere ? [] : (() => { try { return whereRead(role, { root: r }); } catch { return []; } })();
  const head = depth ? `${depth.pending} message(s) now wait in this role's queue, oldest ${depth.oldestWaiting} — sending appends, it does not deliver.` : '';
  /* A remote caller (hub_queue_send over HTTP) is on another machine: "this node" would read as
   * its own, and the queue file's path is a place on the server's disk it has no use for. It
   * gets the same verdict about the server's node, and no path. */
  const here = remote ? "the server's node" : 'this node';
  const Here = remote ? "The server's node" : 'This node';
  const note = !depth || depth.pending <= 1 ? null
    : seenHere
      ? `${head} This role IS consumed on ${here}, so a depth that keeps climbing means its consumer stopped: check it is waiting, and run hub doctor there for a cursor it cannot write.`
      : readOn.length
        ? `${head} ${Here} has never consumed this role; it is read on ${readOn.map(x => x.node).join(', ')} (last read ${readOn[0].at || 'at an unknown time'}), counted ${remote ? 'on the server' : 'here'} as of the last mesh sync. A depth that keeps climbing means that reader stopped: check it there.`
        : `${depth.pending} message(s) are in this role's queue as seen ${remote ? "from the server" : 'FROM HERE'}, oldest ${depth.oldestWaiting}. ${Here} has never consumed this role, and no node has left a read mark for it — so either nobody reads it, or its reader runs a hubd from before read marks and its cursor never leaves that node. Check on the node that runs the role.`;
  return { ...(remote ? {} : { file }), id, ...(taskKnown === undefined ? {} : { task, taskKnown, ...(asGiven ? { taskAsGiven: asGiven } : {}) }),
    ...(depth ? { pending: depth.pending, oldestWaiting: depth.oldestWaiting, ...(remote ? {} : { consumedHere: seenHere }),
      ...(readOn.length ? { readOn: readOn.map(x => x.node) } : {}),
      ...(note ? { note } : {}) } : {}),
    /* Read is handled, for a sender (task 387): a sender that saw "unacked" sent again, not knowing
     * whether it had been read; 37% of a day's messages were ever acked. What a sender acts on is
     * `pending`, what nobody has read. A block whose reader's session ended in
     * the middle of its turn still comes back to the next reader (redeliverable), unseen here. */
    ...(repliedAcked.length ? { repliedAcked } : {}), ...replaceInfo, ...openInfo };
}

/* A report that closed a task answers the blocks its author was sent about it. The root is the one
 * the report's own delivery below uses. */
setReportReplyAck((role, task) => ackRepliedBlocks(role, task, { root: resolveQueueRoot() }));

/** Ids of the blocks `role` was handed within a day and has not acked, the newest 10, oldest first. */
export function openBlocksOf(role, { root } = {}) {
  const dayAgo = Date.now() - 86400000;
  return getUnacked(role, { root: root ?? resolveQueueRoot() }).blocks
    .filter(b => b.ts && parseTs(b.ts).getTime() >= dayAgo).map(b => String(b.id)).slice(-10);
}
setReportOpenBlocks(role => openBlocksOf(role));

/* A report addressed to a role (hub_report to / TO:) is delivered to its queue (task 383). A role is
 * one with a role card or a queue file; a short name stands for the one fleet role that ends in it. Anything else is said back as not delivered, never dropped silently. */
setReportDelivery((to, text, { from, task } = {}) => {
  try {
    const reg = roleRegistry();
    let role = String(to).replace(/^@/, '').trim().toLowerCase();
    // a short name ("orchestrator") is the one fleet role whose name ends in it, when there is exactly one
    if (!reg.has(role)) {
      const fl = [...reg.values()].filter(x => x.rank === 'fleet' && x.role.endsWith('-' + role)).map(x => x.role);
      if (fl.length === 1) role = fl[0];
    }
    try { assertRole(role); } catch { return { ok: false, why: 'not a role name' }; }
    const root = resolveQueueRoot();
    const qdir = path.join(root, 'queues');
    let hasQueue = false;
    try { hasQueue = fs.readdirSync(qdir).some(f => f === `${role}.queue.md` || (f.startsWith(role + '.') && f.endsWith('.queue.md'))); } catch {}
    if (!reg.has(role) && !hasQueue) return { ok: false, why: 'no role card and no queue by that name' };
    // a long report about a task is sent as its head and a pointer to the journal, the rule above
    const body = task != null && task !== '' && text.length > TASK_MSG_MAX ? text.slice(0, TASK_MSG_MAX - 60) + '… (the whole report is in the journal)' : text;
    queueSendChecked(role, body, { from, root, task });
    return { ok: true, role };
  } catch (e) { return { ok: false, why: String(e.message || e).split('\n')[0].slice(0, 160) }; }
});


/* hub noise: what the hub wrote in a window, by kind, and how much of it is a decision (task 387).
 * The goal it measures against: a day's journal within 250 entries, decisions, blockers and
 * handoffs not lost. Decisions are the journal's decisions and verdicts; the rest is counted so the
 * part that grows is seen. */
export const NOISE_GOAL = 250;
const NOISE_DECISION = new Set(['decision', 'verdict']);
export function runNoise({ since = '24h', root } = {}) {
  const sinceMs = sinceToMs(since);
  const days = Math.max((Date.now() - sinceMs) / 86400000, 1 / 24);
  const kinds = {};
  let total = 0, decisions = 0, bytes = 0;
  for (const e of journalEntries(sinceMs)) {
    if (!(parseTs(e.ts).getTime() >= sinceMs)) continue;
    if (e.private) continue;   // the life braid is this machine's, not the hub's flow
    total++;
    bytes += JSON.stringify(e).length + 1;
    const k = e.kind || 'note';
    kinds[k] = (kinds[k] || 0) + 1;
    if (NOISE_DECISION.has(k) || (k === 'note' && /^\s*(ACCEPT|REJECT)\b/.test(e.text || ''))) decisions++;
  }
  const cardLog = cardLogEntries(null, { sinceMs }).length;
  let reflections = 0; for (const _ of reflectLocalEntries(sinceMs)) reflections++;
  const qdir = path.join(root ?? resolveQueueRoot(), 'queues');
  let messages = 0;
  try {
    for (const f of fs.readdirSync(qdir).filter(f => f.endsWith('.queue.md'))) {
      let t = ''; try { t = fs.readFileSync(path.join(qdir, f), 'utf8'); } catch { continue; }
      for (const m of t.matchAll(/^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · from /gm)) if (parseTs(m[1]).getTime() >= sinceMs) messages++;
    }
  } catch {}
  const perDay = (n) => Math.round(n / days);
  return {
    since: new Date(sinceMs).toISOString().slice(0, 16).replace('T', ' '), days: Math.round(days * 100) / 100,
    journal: { entries: total, perDay: perDay(total), kb: Math.round(bytes / 1024), goalPerDay: NOISE_GOAL, overGoal: perDay(total) > NOISE_GOAL,
      decisions, decisionShare: total ? Math.round((decisions / total) * 1000) / 10 : 0,
      byKind: Object.fromEntries(Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, { n, perDay: perDay(n) }])) },
    cardLog: { entries: cardLog, perDay: perDay(cardLog) },
    reflectionsHere: { entries: reflections, perDay: perDay(reflections) },
    queues: { messages, perDay: perDay(messages) },
  };
}
