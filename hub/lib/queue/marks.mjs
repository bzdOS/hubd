/**
 * marks.mjs — how far a reader of a role got, visible from every node.
 */
import fs from 'node:fs';
import path from 'node:path';
import { now } from '../base/env.mjs';
import { withLock, atomicWrite, readObject, readDir } from '../base/fs.mjs';
import { nodeName, readCursor, readTail } from './files.mjs';

export const BLOCK_HEAD = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from .*$/gm;
export const lastHeaderIn = (text) => { const m = text.match(BLOCK_HEAD); return m ? m[m.length - 1] : null; };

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
export function recordRead(qdir, reader, f, off, mark) {
  const p = markFile(qdir, reader.role, nodeName());
  withLock(p, () => {
    const m = readObject(p, {});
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
export function publishPositions(qdir, stateDir, files, reader) {
  const have = readObject(markFile(qdir, reader.role, nodeName()), {});
  const slot = (reader.sub ? (have.subs || {})[reader.sub] : have.files) || {};
  for (const f of files) {
    const { off, mark } = readCursor(path.join(stateDir, `${f}.offset`));
    if (mark && !(slot[f] && slot[f].mark === mark)) recordRead(qdir, reader, f, off, mark);
  }
}

/** Every node's read marks for `role`, as [{ node, files, subs }]. A mark that cannot be read counts
 *  as nothing read, which only shows the queue deeper. `strict` is for a caller that removes blocks
 *  by the marks: there a missing one would let an anchored block go. */
export function readMarks(qdir, role, { strict = false } = {}) {
  const names = readDir(path.join(qdir, READ_DIR));
  const out = [];
  for (const n of names) {
    const m = /^([^.]+)\.([^.]+)\.json$/.exec(n);   // neither a role nor a node holds a dot
    if (!m || m[1] !== role) continue;
    let j = null;
    try { j = readObject(path.join(qdir, READ_DIR, n), null); } catch (e) { if (strict) throw e; }
    if (j) out.push({ node: m[2], files: j.files || {}, subs: j.subs || {} });
  }
  return out;
}

/** The marks for file `f` — the shared reader's, or subscriber `sub`'s — as [{ node, entry }]. */
export const marksFor = (marks, f, sub = null) => marks
  .map(m => ({ node: m.node, entry: sub ? (m.subs[sub] || {})[f] : m.files[f] }))
  .filter(x => x.entry && x.entry.mark);

/* The index in `text` just past the block whose header is `mark`, or -1 when no whole line of
 * `text` is the mark. Last occurrence first, the same way a shrunken file's cursor finds its
 * watermark. A block ends on the newline before the next header: where a reader's cursor stops. */
export function blockEndAt(text, mark) {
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
export function readPosition(full, size, local, entries, buf = null) {
  let off = local == null ? 0 : Math.min(Math.max(0, local), size), by = null, at = null, seen = local != null;
  for (const { node, entry } of entries) {
    const o = markOffset(full, size, entry, buf);
    if (o == null) continue;
    seen = true;
    if (o > off) { off = o; by = node; at = entry.at || null; }
  }
  return { off, by, at, seen };
}
