/**
 * files.mjs — the queue root, roles and subscribers, shard files and cursors.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HUB, JOURNAL_NODE, escRe, slugify } from '../base/env.mjs';
import { hubName, readDir, readList, readObject, readText, replaceFile, HubReadError } from '../base/fs.mjs';
import { sessionId, subscriberId } from '../session.mjs';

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
export function resolveQueueRootInfo({ quiet = false } = {}) {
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

  if (sawRepo && !_warnedFallback && !quiet) {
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
export function assertSubscriber(sub) {
  if (sub == null || sub === '') return sub;
  if (typeof sub !== 'string' || !SUBSCRIBER_RE.test(sub)) {
    throw new Error(`invalid subscriber ${JSON.stringify(sub)}: letters, digits, ".", "-" and "_" only (it names a cursor directory)`);
  }
  return sub;
}

/** Every file that carries this role: <role>.queue.md (legacy) and <role>.<node>.queue.md. */
export function roleFileRe(role) {
  const esc = escRe(role);
  return new RegExp(`^${esc}(\\.[^.]+)?\\.queue\\.md$`);
}

/* A queue file is <role>.<node>.queue.md, or <role>.queue.md from before per-node files (still
 * read, never written). A role holds no dot, so the split is exact. */
export const SHARD_RE = /^(.+?)(?:\.([^.]+))?\.queue\.md$/;
/** Every queue file in `qdir` as {file, role, node}; [] when there is no such directory. */
export function listShards(qdir) {
  const names = readDir(qdir);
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
  // a name whose file moved on to cold, or whose late acks lie here, is still that file's
  const inCold = new Set(readDir(path.join(root, 'cold', 'queues', 'archive')).map(hubName));
  const taken = (f) => fs.existsSync(f) || fs.existsSync(acksPath(f)) || inCold.has(path.basename(f));
  for (let n = 2; taken(dest); n++) dest = path.join(adir, file.replace(/\.queue\.md$/, `.${n}.queue.md`));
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
export function readTail(file, off, size, { exact = false } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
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
  } catch (e) {
    if (e.code === 'ENOENT') throw e;
    throw new HubReadError(file, e.code || String(e));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/* The subscriber namespaces under a .qstate dir: exactly the directory names a subscriber can have.
 * __watchall__ (the tap root) and _archive (retired namespaces) cannot match SUBSCRIBER_RE, which is
 * why they are named with a leading underscore — every reader skips them by construction. */
export const NS_ARCHIVE = '_archive';
export function subscriberDirs(stateDir) {
  return readDir(stateDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && SUBSCRIBER_RE.test(d.name)).map(d => d.name);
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
  return readList(path.join(root, 'subscriber-roles.json')).filter(r => typeof r === 'string' && r);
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
export function nodeName() {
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
  names = readDir(qdir);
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
  const raw = readText(offFile);
  if (raw === null) return { off: 0, mark: null };
  const nl = raw.indexOf('\n');
  return { off: parseInt(raw.trim(), 10) || 0, mark: nl === -1 ? null : (raw.slice(nl + 1).trim() || null) };
};
export const writeCursor = (offFile, off, mark) => {
  // Never in place (an empty cursor reads as 0: the whole queue again); shared with the group.
  replaceFile(offFile, mark ? `${off}\n${mark}\n` : String(off));
};

// ── Delivery acknowledgement ──
// When a block is delivered (cursor advanced past it), its id is recorded as "delivered".
// When the consumer confirms processing, it moves to "acked". The sender can query unacked
// blocks to detect zombie consumers that read but never responded.

export function acksPath(qfile) { return qfile.replace(/\.queue\.md$/, '.acks'); }

/** Ask for a sync now, not at the timer's next turn: a person reads the chat this was written into. An empty file
 *  under .qstate (this node's, never synced) that the node's scheduler may watch for (docs/recipes.md). */
export function wantSync(root) {
  const file = path.join(root, '.qstate', 'sync-now');
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); replaceFile(file, ''); } catch { /* the timer brings it */ }
}

/* ── What hubd remembers of one session ──
 * <queue root>/.qstate/_mail/<session>.json, this node's and never synced: the queues the session
 * waited on, and what its new-mail line already said (notice.mjs). */
let server = false;
/** The MCP server says so once: its parent is the client for as long as the session lives, where a
 *  CLI call's parent is a shell of its own each time and identifies nothing. */
export const noticeFromServer = () => { server = true; };
export const serverSession = () => (server ? sessionId() : null);
/** The keys a session is remembered by: the reader's own name when the harness gives one (the same
 *  across its MCP server and its CLI calls), and the server's session. */
export function sessionKeys() {
  const named = ['HUBD_SUBSCRIBER', 'HUBD_SESSION', 'HUBD_AGENT', 'HUBD_SUBSCRIBER_AS'].some(k => (process.env[k] || '').trim()) ? subscriberId() : null;
  return [...new Set([named, serverSession()].filter(Boolean))];
}
export const statePath = (root, key) => path.join(root, '.qstate', '_mail', slugify(key).slice(0, 100) + '.json');
export function readState(file) { try { return readObject(file, {}); } catch { return {}; } }
const STATE_KEEP_MS = 30 * 86400000;
export function writeState(file, state) {
  if (!fs.existsSync(file)) {   // a new session is when the old ones' files are dropped
    const dir = path.dirname(file);
    for (const f of readDir(dir)) {
      try { const p = path.join(dir, f); if (Date.now() - fs.statSync(p).mtimeMs > STATE_KEEP_MS) fs.unlinkSync(p); } catch {}
    }
    fs.mkdirSync(dir, { recursive: true });
  }
  replaceFile(file, JSON.stringify(state) + '\n');
}
/** A queue wait on `role`: from now on the session reads it. `subscriber` is its own cursor on a
 *  broadcast role, null for the shared one. */
export function noteWaited(root, role, subscriber = null) {
  try {
    for (const key of sessionKeys()) {
      const file = statePath(root, key);
      const state = readState(file);
      if (state.waited && state.waited[role] === subscriber) continue;
      (state.waited ??= {})[role] = subscriber;
      writeState(file, state);
    }
  } catch { /* a hint that cannot be kept never fails a wait */ }
}
