/* cold.mjs — HUB/cold, the hub's second git repository: history a node keeps and a device does not
 * carry. The main repository ignores it; scripts/mesh-sync.sh exchanges both. Readers take HUB and
 * HUB/cold as one; only the move below writes there, and only when cold/.git exists.
 *
 * What moves is the ledger's closed segments (sessions.mjs): never written again, and most of the
 * ledger's size. A clone that takes the last state only (depth 1) is lighter by what left.
 *
 * A move loses nothing at any point it can stop at:
 *   - a segment is copied into cold under its name plus its content's hash, so two different files
 *     can never meet under one name, and copying the same one again is a no-op;
 *   - cold commits, then the move reads back what cold's HEAD holds and compares, by number of lines
 *     and the digest of the sorted lines: the ledger before = the ledger after + cold. Any
 *     difference and nothing is removed;
 *   - only then does the segment leave HUB. Stopped before that, it is in both places, and a reader
 *     takes each session once, in its newest version.
 * What stays behind for a node with no cold clone is a stub, one line per moved session in
 * ledger.<node>._moved.jsonl: its id, version, reader version and times, and no steps. An ingest of
 * a hubd from before cold knows nothing of the other repository; the stubs are what tell it that
 * those sessions are taken in already, so it does not append its whole history again. A reader with
 * cold reads cold first and keeps the first of two equal versions: the whole row, never the stub.
 *
 * The removal reaches the peers through mesh-sync, which lets it through only when cold on this
 * node's mirror already holds those lines. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HUB, JOURNAL_NODE } from './base/env.mjs';
import { readBytes, readDir, readObject, replaceFile, appendWhole, readText, shareMode, withLock } from './base/fs.mjs';
import { execGit } from './base/git.mjs';

export const coldDir = () => path.join(HUB, 'cold');
export const coldReady = () => fs.existsSync(path.join(coldDir(), '.git'));
/* Tracked in the main repository, so it travels with the removal: a node that reads it and has no
 * cold clone knows its own past is elsewhere (see coldMissing). */
export const coldMarker = () => path.join(HUB, 'cold.json');

const SEGMENT_RE = /^ledger\.[a-z0-9_-]+-(\d{4})-(\d{2})(\.\d+)?\.jsonl$/;
const DAY = 86400000;
const git = (dir, args, opts = {}) => execGit(args, { cwd: dir, maxBuffer: 1 << 30, ...opts });
const gitTry = (dir, args) => { try { return git(dir, args).trim(); } catch { return ''; } };
const who = () => ['-c', `user.name=${JOURNAL_NODE}`, '-c', `user.email=hubd-mesh@${JOURNAL_NODE}`];
const isRepo = () => fs.existsSync(path.join(HUB, '.git'));

/** Why the ledger cannot be taken in here, or null. A node without cold would not see what moved
 *  and would append its whole history to the main repository again. */
export function coldMissing() {
  if (coldReady() || !(readObject(coldMarker(), {}).moved || []).includes('ledger')) return null;
  return 'the older part of this hub\'s ledger is in its cold repository, and this node has no clone of it: run `hub cold init <url>` first';
}

/** Keep the main repository from taking cold/ in, on this node, whatever .gitignore says. */
function excludeCold() {
  if (!isRepo()) return;
  const file = path.join(HUB, '.git', 'info', 'exclude');
  if ((readText(file) ?? '').split('\n').includes('/cold/')) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  appendWhole(file, '/cold/\n');
}

/** hub cold init [url]: make HUB/cold, from the url when it already holds a branch. */
export function coldInit({ url } = {}) {
  const dir = coldDir();
  const branch = (isRepo() && gitTry(HUB, ['symbolic-ref', '--short', 'HEAD'])) || 'main';
  if (coldReady()) {
    excludeCold();
    if (url && !gitTry(dir, ['remote', 'get-url', 'origin'])) git(dir, ['remote', 'add', 'origin', url]);
    return { dir, created: false, origin: gitTry(dir, ['remote', 'get-url', 'origin']) || null };
  }
  if (readDir(dir).length) throw new Error(`${dir} holds files and is no git repository: move them away first`);
  excludeCold();
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  let cloned = false;
  if (url) {
    git(dir, ['remote', 'add', 'origin', url]);
    if (git(dir, ['ls-remote', '--heads', 'origin', branch]).trim()) {
      git(dir, ['fetch', '-q', 'origin', branch]);
      git(dir, ['reset', '-q', '--hard', `origin/${branch}`]);
      cloned = true;
    }
  }
  if (!cloned) {
    replaceFile(path.join(dir, '.gitignore'), '*.lock\n*.tmp.*\n');
    git(dir, ['add', '.gitignore']);
    git(dir, [...who(), 'commit', '-q', '-m', 'cold: empty']);
    if (url) git(dir, ['push', '-q', '-u', 'origin', branch]);
  }
  return { dir, created: true, cloned, origin: url || null };
}

const linesOf = (bytes) => {
  const l = bytes.toString('latin1').split('\n');
  if (l[l.length - 1] === '') l.pop();
  return l;
};
/* A multiset of lines: how many, and the digest of their digests in sorted order. */
function measure(parts) {
  const all = [];
  for (const bytes of parts) for (const l of linesOf(bytes)) all.push(crypto.createHash('sha256').update(l, 'latin1').digest('hex'));
  all.sort();
  const sum = crypto.createHash('sha256');
  for (const d of all) sum.update(d);
  return { lines: all.length, sum: sum.digest('hex') };
}
const same = (a, b) => a.lines === b.lines && a.sum === b.sum;

/* The newest moment a segment speaks of; its month's end when no line says. */
function newestOf(name, bytes) {
  let t = 0;
  for (const l of bytes.toString('utf8').split('\n')) {
    if (!l.trim()) continue;
    try { const r = JSON.parse(l); if (r && r.t1 > t) t = r.t1; } catch {}
  }
  const m = SEGMENT_RE.exec(name);
  return t || Date.UTC(Number(m[1]), Number(m[2]), 1) - 1;
}

/** The closed segments a move would take: untouched for `days`, and committed in the main
 *  repository as they are (what is not yet committed goes after the next sync). Read-only. */
export function coldPlan({ days = 0 } = {}) {
  const files = [], held = [];
  for (const name of readDir(HUB).filter(f => SEGMENT_RE.test(f)).sort()) {
    const bytes = readBytes(path.join(HUB, name));
    if (bytes === null) continue;
    if (days > 0 && Date.now() - newestOf(name, bytes) < days * DAY) continue;
    const blob = git(HUB, ['hash-object', '--no-filters', name]).trim();
    if (isRepo() && gitTry(HUB, ['rev-parse', '-q', '--verify', `HEAD:${name}`]) !== blob) { held.push({ file: name, why: 'not committed yet' }); continue; }
    files.push({ file: name, bytes: bytes.length, to: name.replace(/\.jsonl$/, `.${blob.slice(0, 12)}.jsonl`) });
  }
  return { ready: coldReady(), days, files, held };
}

/* Per session id, its newest row in these files' bytes. */
function newestRows(parts) {
  const best = new Map();
  for (const bytes of parts) for (const l of bytes.toString('utf8').split('\n')) {
    if (!l.trim()) continue;
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (r && typeof r.id === 'string' && !(best.get(r.id)?.v >= r.v)) best.set(r.id, r);
  }
  return best;
}

export const stubFile = () => path.join(HUB, `ledger.${JOURNAL_NODE}._moved.jsonl`);

/* A stub for every session that leaves and that no file staying in the hub speaks of as newly. */
function leaveStubs(leaving, staying) {
  const have = newestRows(staying);
  const lines = [...newestRows(leaving).values()].filter(r => !(have.get(r.id)?.v >= r.v))
    .map(({ id, v, rd, t0, t1 }) => JSON.stringify({ id, v, rd, t0, t1, log: [] }) + '\n');
  if (!lines.length) return;
  appendWhole(stubFile(), lines.join(''));
  shareMode(stubFile());
}

/** Move the planned segments into cold. Returns what moved and the two measures that agreed. */
export function coldMove({ days = 0 } = {}) {
  if (!coldReady()) throw new Error('this hub has no cold repository here: run `hub cold init <url>` first');
  excludeCold();
  const dir = coldDir();
  // this node's ingest may close a segment at any moment; nobody else writes these files
  return withLock(path.join(HUB, `ledger.${JOURNAL_NODE}.jsonl`), () => {
    const plan = coldPlan({ days });
    if (!plan.files.length) return { ...plan, moved: [], before: null, after: null };
    const moving = new Set(plan.files.map(f => f.file));
    const staying = readDir(HUB).filter(f => /^ledger\..+\.jsonl$/.test(f) && !moving.has(f));
    const kept = new Map(plan.files.map(f => [f.file, readBytes(path.join(HUB, f.file))]));
    const stayed = staying.map(f => readBytes(path.join(HUB, f)));
    const before = measure([...stayed, ...kept.values()]);

    for (const f of plan.files) {
      const target = path.join(dir, f.to), have = readBytes(target);
      if (have === null) replaceFile(target, kept.get(f.file));
      else if (!have.equals(kept.get(f.file))) throw new Error(`cold/${f.to} exists with other contents than ${f.file}: nothing moved`);
    }
    git(dir, ['add', '--', ...plan.files.map(f => f.to)]);
    if (gitTry(dir, ['diff', '--cached', '--name-only'])) git(dir, [...who(), 'commit', '-q', '-m', `cold: ${plan.files.length} ledger segment(s) from ${JOURNAL_NODE}`]);

    // what cold's HEAD holds, not what was just written, together with what stays in the hub
    const inCold = plan.files.map(f => git(dir, ['cat-file', 'blob', `HEAD:${f.to}`], { encoding: 'buffer' }));
    const after = measure([...staying.map(f => readBytes(path.join(HUB, f))), ...inCold]);
    if (!same(before, after)) throw new Error(`the ledger before (${before.lines} lines) is not what stays plus cold (${after.lines} lines): nothing moved`);
    for (const f of plan.files) {
      if (!readBytes(path.join(HUB, f.file))?.equals(kept.get(f.file))) throw new Error(`${f.file} changed during the move: nothing moved`);
    }

    // before the removal: stopped between the two, a session is in a stub and in its segment
    leaveStubs([...kept.values()], stayed);
    const marker = '{"moved":["ledger"]}\n';
    if (readText(coldMarker()) !== marker) replaceFile(coldMarker(), marker);
    for (const f of plan.files) fs.unlinkSync(path.join(HUB, f.file));

    // With a mirror, the removal is mesh-sync's to commit, after cold has reached the mirror. A hub
    // with none is where the others fetch from: cold is already committed here, so the removal is too.
    let commit = null;
    if (isRepo() && !gitTry(HUB, ['remote']).split('\n').includes('origin')) {
      const paths = ['cold.json', ...[stubFile()].filter(f => fs.existsSync(f)).map(f => path.basename(f)), ...plan.files.map(f => f.file)];
      git(HUB, ['add', '-A', '--', ...paths]);
      git(HUB, [...who(), 'commit', '-q', '-m', `cold: ${plan.files.length} ledger segment(s) moved`, '--', ...paths]);
      commit = git(HUB, ['rev-parse', '--short', 'HEAD']).trim();
    }
    return { ...plan, moved: plan.files, before, after, commit };
  });
}
