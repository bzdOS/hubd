/**
 * policy.mjs — what may be put before the owner, and how much may wait unread.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HUB, now, parseTs } from '../base/env.mjs';
import { ownerRoles, roleRegistry } from '../core/rules-read.mjs';
import { envLimit } from '../base/guard.mjs';
import { loadTasks } from '../core/tasks-store.mjs';
import { journalAppend } from '../core/journal-write.mjs';
import { journalTail } from '../core/journal-read.mjs';
import { acksPath, listShards, readCursor, readTail, resolveQueueRoot, roleFileRe, subscriberDirs, subscriberRoles } from './files.mjs';
import { marksFor, readMarks, readPosition } from './marks.mjs';
import { BLOCK_RE, idOf, readAcks, ackedBlocks } from './blocks.mjs';
import { readDir, readObject } from '../base/fs.mjs';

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
  q = readObject(path.join(HUB, 'limits.json'), {}).queue || {};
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
  o = readObject(path.join(HUB, 'limits.json'), {}).owner || {};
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
export function forOwner(role, body, { from, cls, task }) {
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
 * furthest ahead in each file — and past the last block the ack log says was handed out, less the acked ones. A reader
 * on a hubd from before read marks leaves no mark, but its acks travel with the mesh, and a reader
 * hands a file out in order: a block it was handed was reached past every block above it,
 * including those written before blocks had ids, which no ack can name. Every doubt is counted as
 * read: the cap refuses on this number, and a refusal must not be wrong. */
export function unreadLoad(role, { root } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const stateDir = path.join(r, '.qstate');
  const fileRe = roleFileRe(role);
  let files;
  files = readDir(qdir).filter(f => fileRe.test(f));
  const marks = readMarks(qdir, role);
  const subs = new Set();
  if (subscriberRoles(r).includes(role)) {
    for (const s of subscriberDirs(stateDir)) subs.add(s);
    for (const m of marks) for (const s of Object.keys(m.subs)) subs.add(s);
  }
  const cursor = (p) => (fs.existsSync(p) ? readCursor(p).off : null);
  const closed = ackedBlocks(r, role);
  let msgs = 0, bytes = 0;
  const where = [];
  for (const f of files) {
    const full = path.join(qdir, f);
    let size = 0; try { size = fs.statSync(full).size; } catch { continue; }
    let off = readPosition(full, size, cursor(path.join(stateDir, `${f}.offset`)), marksFor(marks, f)).off;
    for (const s of subs) off = Math.max(off, readPosition(full, size, cursor(path.join(stateDir, s, `${f}.offset`)), marksFor(marks, f, s)).off);
    if (off >= size) continue;
    let tail; try { tail = readTail(full, off, size); } catch { continue; }
    const handed = new Set(readAcks(acksPath(full)).filter(a => a.status === 'delivered').map(a => idOf(a.id)));
    const heads = [...tail.matchAll(BLOCK_RE)];
    let last = -1;
    heads.forEach((m, i) => { if (m[3] && handed.has(idOf(m[3]))) last = i; });
    const w = { file: f, msgs: 0, bytes: 0, since: null };
    heads.forEach((m, i) => {
      if (i <= last || (m[3] && closed(f, idOf(m[3])))) return;
      w.since ??= m[1];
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
export function assertRoom(role, root, add, sender) {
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
