/**
 * fs.mjs — how hubd reads and writes files: the strict readers, the lock, the atomic replace, the history file, the journal
 * segments and every append to a log.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HISTORY, HUB, HUB_VIA } from './env.mjs';

/* ── Reading what is about to be written back ──
 * Empty means one thing: the file or directory is not there. Anything else that keeps it from being
 * read (rights, a directory where a file belongs, a failing disk, broken JSON) is an error with the
 * path and the code, because a writer that took it for "nothing yet" replaces what it could not see. */
export class HubReadError extends Error {
  constructor(path, code) {
    super(`hub file unreadable: ${path}: ${code}`);
    this.name = 'HubReadError';
    this.path = path;
    this.code = code;
  }
}

/* A reader throws, so that no command takes what it could not read for nothing. doctor is the one
 * exception: it is asked what is broken, so it takes each such error as a finding and reads on. */
let finding = null;
export function reportUnreadable(report) { finding = report; return () => { finding = null; }; }
const fail = (path, code) => {
  const e = new HubReadError(path, code);
  if (!finding) throw e;
  finding(e);
  return null;
};

const absent = (path, e) => (e && e.code === 'ENOENT' ? null : fail(path, (e && e.code) || String(e)));

/** A file's text, or null when there is no such file. */
export function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return absent(file, e); }
}

/** A directory's names; [] when there is no such directory. */
export function readDir(dir, opts) {
  try { return fs.readdirSync(dir, opts); } catch (e) { return absent(dir, e) ?? []; }
}

/** A file's bytes, or null when there is no such file. */
export function readBytes(file) {
  try { return fs.readFileSync(file); } catch (e) { return absent(file, e); }
}

/** A JSON file holding a list; [] when there is no such file. */
export function readList(file) {
  const text = readText(file);
  if (text === null) return [];
  let value;
  try { value = JSON.parse(text); } catch { return fail(file, 'broken JSON') ?? []; }
  if (!Array.isArray(value)) return fail(file, 'not a JSON list') ?? [];
  return value;
}

/** A JSON file holding an object, or `fallback` when there is no such file. */
export function readObject(file, fallback) {
  const text = readText(file);
  if (text === null) return fallback;
  let value;
  try { value = JSON.parse(text); } catch { return fail(file, 'broken JSON') ?? fallback; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(file, 'not a JSON object') ?? fallback;
  return value;
}

/** Why the hub directory cannot be used, or null. `mayCreate` is a command about to write: a hub
 * that is not there yet is its to make. */
export function dirProblem(dir, { mayCreate = false } = {}) {
  try {
    if (!fs.statSync(dir).isDirectory()) return 'ENOTDIR';
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
    fs.readdirSync(dir);
  } catch (e) {
    return e.code === 'ENOENT' && mayCreate ? null : e.code || String(e);
  }
  return null;
}

/* Asked once per command and per tool call, before anything is printed. Without it a wrong or
 * unmounted hub answers like an empty one: every list is empty and the exit code is 0. The team
 * directory named by the environment is asked too, since the queues are read from there. */
export function requireHubDir(opts) {
  const named = process.env.HUBD_TEAM_DIR || process.env.HUBD_QUEUE_DIR;
  const dirs = [[HUB, HUB_VIA]];
  if (opts?.team !== false && named && path.resolve(named) !== path.resolve(HUB)) dirs.push([named, 'env HUBD_TEAM_DIR']);
  for (const [dir, via] of dirs) {
    const code = dirProblem(dir, opts);
    if (code) throw new Error(`hub dir unreadable: ${dir}: ${code} (chosen via ${via})`);
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/* `waitMs` is how long a caller stands in line. Two seconds suits a write that may be told "busy,
 * retry"; a caller that must not go on without the lock (the block-id counter) waits past the 30 s
 * after which an abandoned lock is taken over, so only a lock that is held and alive ends its wait. */
export function acquireLock(file, waitMs = 2000) {
  const lock = file + '.lock';
  const deadline = Date.now() + waitMs;
  let madeDir = false;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.closeSync(fd);
      return lock;
    } catch (e) {
      // the directory is made by the first write into it, not by pointing at the hub (ensureHubDirs)
      if (e.code === 'ENOENT' && !madeDir) { madeDir = true; fs.mkdirSync(path.dirname(lock), { recursive: true }); continue; }
      if (e.code !== 'EEXIST') throw e;
      // Check for stale lock: if mtime > 30s old, treat as abandoned and steal it.
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > 30000) {
          /* Steal by RENAME, then look at what was taken. unlink-by-path had a window: two waiters
           * both see the stale lock, the first removes it and takes a fresh one, and the second's
           * unlink then removes that FRESH lock — two holders at once. A rename moves exactly one
           * inode; if the one we moved turns out to be fresh, it is linked back before retrying. */
          const grave = `${lock}.stale.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
          try { fs.renameSync(lock, grave); } catch (renameErr) {
            if (renameErr.code !== 'ENOENT') throw renameErr;
            continue;                                      // someone else took it first — retry
          }
          let fresh = false;
          try { fresh = Date.now() - fs.statSync(grave).mtimeMs <= 30000; } catch {}
          if (fresh) { try { fs.linkSync(grave, lock); } catch {} }
          try { fs.unlinkSync(grave); } catch {}
          if (!fresh) continue;                              // the stale one is gone — retry now
          sleepMs(50);
          continue;
        }
      } catch (statErr) {
        if (statErr.code !== 'ENOENT') throw statErr;
        // Lock vanished between our open attempt and the stat — retry.
        continue;
      }
      sleepMs(50);
    }
  }
  throw Object.assign(new Error('hub busy, retry'), { code: 'HUB_BUSY' });
}

export function releaseLock(lock) {
  try { fs.unlinkSync(lock); } catch {}
}

/* A file in a SHARED directory must be writable by the group that shares it.
 *
 * On a fleet node one hub directory is written by several users — the roles under one account, the
 * sync under another, an operator under a third. The directory is group-writable and setgid, so
 * everyone can create files in it; but a file created with the default umask (0022) is writable by
 * its OWNER only, and the next user to need it is locked out of that one file forever. Measured
 * 2026-09-14 on bsdbox: the role ran as `freebsd`, its queue cursor had been created by `agent`
 * as rw-r--r--, and nine orders sat undelivered because a byte offset could not be advanced (task
 * maple-98). mesh-sync cannot repair it either — chmod requires ownership, and the file
 * belongs to the other user.
 *
 * So the rule is applied where the file is born: if the containing directory grants group write,
 * the file does too. A private hub (no group write on the directory) is untouched, which is every
 * single-user install. Failures are ignored on purpose — not owning the file is exactly the case
 * this prevents in the future, and it must never break the write that is happening now. */
export function shareMode(file) {
  try {
    const dir = fs.statSync(path.dirname(file));
    // shared = group write OR setgid: a shared hub dir that lost g+w (seen 14.12, 2755) still
    // carries setgid, and every file born in it must stay writable by the group
    if (!(dir.mode & 0o020) && !(dir.mode & 0o2000)) return; // private directory — leave modes alone
    const st = fs.statSync(file);
    if ((st.mode & 0o060) === 0o060) return;               // already group rw
    fs.chmodSync(file, st.mode | 0o060);
  } catch {}
}

/** A JSON file's value, or `fallback` when it is missing, unreadable, malformed or null. */
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) ?? fallback; } catch { return fallback; }
}

export function atomicWrite(file, data) {
  const tmp = file + '.tmp.' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(tmp, typeof data === 'string' ? data : JSON.stringify(data, null, 1));
    fs.renameSync(tmp, file);
    shareMode(file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {} // cleanup on error or after successful rename
  }
}

// replaceFile:start
//   purpose: rewrite a whole file so that a failed write (disk full) leaves the old contents, never
//     an empty or half file.
//   input: file, data (string or Buffer); mode: the permissions the new contents have from the
//     first byte. Without it the file keeps the ones it had, and a shared hub's group bit is added.
//   invariant: the data is written beside the target and renamed over it; a symlinked target stays
//     a link, what it points at is replaced.
export function replaceFile(file, data, { mode = null } = {}) {
  let real = file, perm = mode;
  try { real = fs.realpathSync(file); perm = mode ?? (fs.statSync(real).mode & 0o7777); } catch {}
  const tmp = real + '.tmp.' + process.pid;
  try {
    try { fs.unlinkSync(tmp); } catch {}
    const fd = fs.openSync(tmp, 'wx', perm ?? 0o666);
    try {
      if (perm !== null) fs.fchmodSync(fd, perm);   // the umask must not narrow a mode that was asked for
      fs.writeFileSync(fd, data);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, real);
    if (mode === null) shareMode(real);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}
// replaceFile:end

// appendWhole:start
//   purpose: the one way a line or a block is added to a log: it lands whole or not at all.
//   input: file (created when missing), text (a string, or bytes with line:false); line:false when the text continues what is already
//     there (bytes carried over from another file), so no newline is put before it.
//   invariant: a write that fails (disk full, size limit) cuts the file back to the length it had,
//     unless somebody else appended meanwhile; a tail left without a newline by an earlier torn
//     write is closed first, so the new record is not glued to it and lost with it.
export function appendWhole(file, text, { line = true } = {}) {
  const fd = fs.openSync(file, 'a+');
  try {
    const before = fs.fstatSync(fd).size;
    let body = text;
    if (line && before && text.length && text[0] !== '\n') {
      const last = Buffer.alloc(1);
      if (fs.readSync(fd, last, 0, 1, before - 1) === 1 && last[0] !== 10) body = '\n' + text;
    }
    const buf = Buffer.from(body);
    let done = 0;
    try {
      while (done < buf.length) done += fs.writeSync(fd, buf, done, buf.length - done);
    } catch (e) {
      try { if (fs.fstatSync(fd).size === before + done) fs.ftruncateSync(fd, before); } catch {}
      throw e;
    }
  } finally { fs.closeSync(fd); }
}
// appendWhole:end

/* projects/history/<name>.md — superseded digests and rotated card sections. Appended by whichever
 * user happens to write the card, so on a shared hub it needs the same group bit as every other
 * append: the first writer used to leave it rw-r--r--, and the next user's card write then failed
 * on the history step, before the card itself was saved. One helper, so no caller forgets. */
export function appendHistory(name, text) {
  // a file a day (task 397): every node appends to a project's history, so it cannot be moved aside
  // by size the way a node's own log is (two nodes moving it at once would each keep a copy, and the
  // union merge would put the old lines back); a file named by the day is appended to by all and
  // closed by the calendar. projects/history/<name>.md is the history up to this change, kept as is.
  const dir = path.join(HISTORY, name);
  const f = path.join(dir, new Date().toISOString().slice(0, 10) + '.md');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    // in a shared hub the next user appends here too: the folder is group-writable like its parent
    try { if (fs.statSync(HISTORY).mode & 0o020) fs.chmodSync(dir, fs.statSync(dir).mode | 0o2070); } catch {}
  }
  appendWhole(f, text);
  shareMode(f);
  return f;
}
/* HUB/cold, the hub's second repository (cold.mjs): what has left the main one, each file at its own
 * place there with twelve digits of its content's hash before the extension. Readers take both; a
 * node without a clone of it has an empty directory here. */
export const coldDir = () => path.join(HUB, 'cold');
/** The name a file of cold had in the hub. */
export const hubName = (base) => base.replace(/\.[0-9a-f]{12}(?=\.(?:queue\.md|acks|jsonl|md)$)/, '');

/** A project's history files, oldest first: the single file it had before task 397, then a file a
 *  day. A file moved to cold is read there; one that a stopped move left in both places, once. */
export function historyFiles(name) {
  const inHub = [HISTORY, path.join(HISTORY, name)], inCold = inHub.map(d => path.join(coldDir(), path.relative(HUB, d)));
  const of = (dir, re) => readDir(dir).filter(f => re.test(hubName(f))).map(f => ({ at: hubName(f), file: path.join(dir, f) }));
  const family = (i, re) => {
    const here = of(inHub[i], re);
    const moved = of(inCold[i], re).filter(m => {
      const h = here.find(x => x.at === m.at);
      return !h || !readBytes(h.file)?.equals(readBytes(m.file) ?? Buffer.alloc(0));
    });
    return [...moved, ...here].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map(x => x.file);
  };
  const legacy = name + '.md';
  return [...family(0, { test: (f) => f === legacy }), ...family(1, /^\d{4}-\d{2}-\d{2}\.md$/)];
}

/* An append-only file is a segment, not a lifetime (task 397). Git keeps a whole new blob of a file
 * on every commit that touches it, so a log appended to once a minute cost its full size each
 * minute: on one node's day, 9531 new blobs and 10.6 GB of them, 5.7 GB from card history files of
 * up to 20 MB and 3.1 GB from task event logs of up to 9.5 MB, for 21 MB of real change on the wire.
 * Each sync rebuilt those objects, and a node ran out of disk. So a node's own log (its journal, its
 * task events) is moved aside under its month once it passes HUBD_SEGMENT_BYTES (512 KB): a move is
 * the same blob under a new name, and what each commit adds is then bounded by the segment, not by
 * the history. Readers take the family: the segments and the live file. A file every node appends
 * to (card history) goes by the day instead: see appendHistory. */
export const segmentBytes = () => Number(process.env.HUBD_SEGMENT_BYTES) || 512 * 1024;
export function rotateSegment(file, archiveFor) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size <= segmentBytes()) return null;
    const ym = new Date().toISOString().slice(0, 7);
    let n = 1, a;
    do { a = archiveFor(ym, n++); } while (fs.existsSync(a));   // never over an existing segment
    fs.renameSync(file, a);
    return a;
  } catch { return null; }
}

export function withLock(file, fn, waitMs) {
  const lock = acquireLock(file, waitMs);
  try { return fn(); } finally { releaseLock(lock); }
}

/* The "## Digest" body ends at the NEXT "## " heading — never at a literal "## Facts".
 * Cutting on that one name only worked for cards whose following section happens to be
 * Facts. On a hub that localises its sections (HUB/sections.json) or on any card_set card
 * without that exact heading, the "digest" swallowed the whole rest of the body: hub_status
 * and hub_context reported an entire card where a one-liner belongs, and runSync compared a
 * new digest against that blob — so "the digest changed" was true on every sync and archived
 * the full card into history each time. runResourceSet already cut on the next heading; this
 * is the same rule, in one place, for project cards. */
export function digestOf(text) {
  if (!text) return null;
  const i = text.indexOf('## Digest');
  if (i === -1) return null;
  const rest = text.slice(i + '## Digest'.length);
  const nm = rest.match(/\n## /);
  return (nm ? rest.slice(0, nm.index) : rest).trim();
}
