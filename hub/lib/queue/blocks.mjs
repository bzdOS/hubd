/**
 * blocks.mjs — the blocks of a queue file, their ids, acks and times.
 */
import fs from 'node:fs';
import path from 'node:path';
import { now } from '../base/env.mjs';
import { shareMode, readDir, readText } from '../base/fs.mjs';
import { appendWhole } from '../base/fs.mjs';
import { acksPath, readTail, roleFileRe, subscriberRoles } from './files.mjs';
import { blockEndAt, lastHeaderIn } from './marks.mjs';

/* A block's id, the `· id` of its header. Since 0.9.54 it is `<node>-<N>`, the node that wrote it
 * and a number that node counts across every queue of the hub, as a task's id is: no two blocks
 * share one. Before, it was a bare number counted per file, and "id 39" stood in twelve headers of
 * one hub, in four roles' queues; an answer or an ack that named it named any of them. Both are
 * read: a bare number as a number, the ack log's form for it. */
const ID_SRC = '(?:[a-z0-9_-]+-)?\\d+';
export const ID_FULL = new RegExp(`^${ID_SRC}$`);
/** An id as the ack log keeps it: a number for a bare one, else the `<node>-<N>` string. */
export const idOf = (raw) => { const s = String(raw ?? '').trim().toLowerCase(); return /^\d+$/.test(s) ? Number(s) : s; };
export const idN = (id) => (typeof id === 'number' ? id : Number(/(\d+)$/.exec(String(id))?.[1] || 0));
/** Order of two ids within one file: every bare one was written before the first `<node>-<N>`. */
export const idCompare = (a, b) => ((typeof a === 'number') !== (typeof b === 'number') ? (typeof a === 'number' ? -1 : 1) : idN(a) - idN(b));

// Block ID in a queue header: `## YYYY-MM-DD HH:MM · from <sender> · id <id>`
export const BLOCK_ID_RE = new RegExp(`^## \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} · from [^\\n·]+? · id (${ID_SRC})(?![\\w-])`, 'gm');

/* Every block in `text`, header fields and body. The header is the one queueSend writes,
 * `## <ts> · from <sender>[ · id <id>][ · task #<ids>]`, matched whole so that a timestamp quoted
 * inside a message body never starts a block. */
export const BLOCK_RE = new RegExp(`^## (\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}) · from ([^\\n·]+?)(?: · id (${ID_SRC}))?(?: · task #([^\\n]+))?$`, 'gm');
/** A message as the body of a block: a line that every reader would take for a header is set off by one
 *  space, so nobody writes a second block, signed with another name, inside their own. */
export const bodyOf = (text) => text.replace(/^(?=## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from )/gm, ' ');
export function blocksIn(text) {
  const out = [];
  let prev = null;
  for (const m of text.matchAll(BLOCK_RE)) {
    if (prev) out.push({ ...prev.h, body: text.slice(prev.end, m.index) });
    prev = { h: { ts: m[1], from: m[2].trim(), id: m[3] ? idOf(m[3]) : null, task: m[4] ? m[4].trim() : null, at: m.index }, end: m.index + m[0].length };
  }
  if (prev) out.push({ ...prev.h, body: text.slice(prev.end) });
  return out;
}

export function readAcks(acksFile) {
  const out = [];
  for (const line of (readText(acksFile) ?? '').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}   // a torn last line
  }
  return out;
}

export function writeAck(acksFile, id, status, extra = null) {
  appendWhole(acksFile, JSON.stringify({ id, status, ts: now(), ...(extra || {}) }) + '\n');
  shareMode(acksFile);
}

/* ── Urgent ──
 * A line of the ack log with no `id` and no `status`, {urgent: <block id>}: it says something of a
 * block and is no state of it, so a reader from before it (on this node or another) reads the log as
 * it always did, and the block's header stays as every reader parses it. */
export function writeUrgent(acksFile, id, by) {
  appendWhole(acksFile, JSON.stringify({ urgent: id, ts: now(), by }) + '\n');
  shareMode(acksFile);
}
export const urgentIn = (acks) => new Set(acks.filter(a => a.urgent != null).map(a => idOf(a.urgent)));

/* ── Seen ──
 * {seen: <block id>}, a line of the same kind: a session had the message spelled out in full on an
 * answer (notice.mjs). It tells the sender the message arrived; the block stays unread and is handed
 * out as before. One line per block, and none once the log speaks of its delivery. */
export function writeSeen(acksFile, id, by) {
  if (readAcks(acksFile).some(a => idOf(a.seen ?? a.id) === id)) return;
  appendWhole(acksFile, JSON.stringify({ seen: id, ts: now(), by }) + '\n');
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
export function blockStates(acks) {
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
export const heldNow = (e, nowMs = Date.now()) => !!e && !e.acked && !!e.until && Date.parse(e.until) > nowMs;
/* A broadcast has a cursor per reader and one ack log for all of them: a block held there would be
 * passed by every reader and come back to none. */
export function refuseHeldBroadcast(role, root) {
  if (subscriberRoles(root).includes(role)) throw Object.assign(new Error(`${role} is a broadcast role: its messages cannot be put off to a time`), { code: 'bad-time' });
}
/* A block can be acked before any reader is handed it: a sender or a supervisor closes it by id, on
 * this node or another, and the line comes with the mesh. A cursor knows nothing of that, so every
 * view that counts or hands out what lies past a cursor asks here too: an acked block is neither
 * waiting nor handed out. Not for a broadcast role, where one ack log serves all its readers and one
 * reader's ack says nothing about another. A `<node>-<N>` id names one block of the role, whichever
 * file the ack stands in; a bare number is its file's own.
 *
 * Returns closed(file, id). */
export function ackedBlocks(root, role) {
  if (subscriberRoles(root).includes(role)) return () => false;
  const qdir = path.join(root, 'queues');
  const re = roleFileRe(role);
  const perFile = new Map(), named = new Set();
  for (const f of readDir(qdir).filter(x => re.test(x))) {
    const ids = new Set(readAcks(acksPath(path.join(qdir, f))).filter(a => a.status === 'acked').map(a => idOf(a.id)));
    perFile.set(f, ids);
    for (const id of ids) if (typeof id === 'string') named.add(id);
  }
  return (file, id) => id != null && (typeof id === 'number' ? !!perFile.get(file)?.has(id) : named.has(id));
}
/** Where in `text`, a part of queue file `file`, the acked blocks start. */
export const ackedAt = (text, file, closed) => new Set(blocksIn(text).filter(b => closed(file, b.id)).map(b => b.at));

/** The blocks of `text` that are put off to a later time, or `closed` already, cut out of it. */
export function withoutHeld(text, states, closed = () => false) {
  const heads = [...text.matchAll(BLOCK_RE)];
  let out = heads.length ? text.slice(0, heads[0].index) : text;
  heads.forEach((m, i) => {
    if (m[3] && (heldNow(states.get(idOf(m[3]))) || closed(idOf(m[3])))) return;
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
export function offsetAfterShrink(text, mark) {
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
export function notAfter(head, mark) {
  if (head === mark) return true;
  const [h] = blocksIn(head), [w] = blocksIn(mark);
  return !!(h && w && h.id != null && w.id != null && idCompare(h.id, w.id) <= 0 && h.ts <= w.ts);
}

/* The last header in `full` before byte `off`: from the 64 KB before it, or from the whole start
 * when those hold none (a message longer than that). */
export function headerBefore(full, off) {
  const h = lastHeaderIn(readTail(full, Math.max(0, off - 65536), off));
  return h === null && off > 65536 ? lastHeaderIn(readTail(full, 0, off)) : h;
}
