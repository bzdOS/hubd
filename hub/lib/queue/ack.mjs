/**
 * ack.mjs — marking blocks carried out or deferred, and what is still open.
 */
import fs from 'node:fs';
import path from 'node:path';
import { escRe, parseTs } from '../base/env.mjs';
import { acksPath, readCursor, readTail, resolveQueueRoot, roleFileRe } from './files.mjs';
import { marksFor, readMarks, readPosition } from './marks.mjs';
import { BLOCK_ID_RE, ID_FULL, ackedAt, ackedBlocks, blockStates, heldNow, idN, idOf, parseUntil, readAcks, refuseHeldBroadcast, writeAck } from './blocks.mjs';
import { hubName, readDir, readText } from '../base/fs.mjs';
import { closeLetter, letterOpen } from './letters.mjs';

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
  files = readDir(qdir).filter(f => fileRe.test(f));
  const marks = readMarks(qdir, role);
  const closed = ackedBlocks(r, role);

  let pending = 0, oldest = null;
  for (const f of files) {
    const offFile = path.join(stateDir, `${f}.offset`);
    let size = 0; try { size = fs.statSync(path.join(qdir, f)).size; } catch {}
    const { off } = readPosition(path.join(qdir, f), size, fs.existsSync(offFile) ? readCursor(offFile).off : null, marksFor(marks, f));
    if (size <= off) continue;
    // A file this user cannot read is a stall for doctor to name, not a crash inside hub_brief.
    let tail;
    try { tail = readTail(path.join(qdir, f), off, size); } catch (e) { if (e.name === 'HubReadError') throw e; continue; }
    // Match the FULL block header (incl. "· from") that queueSend writes — a bare
    // timestamp pattern also matched such a line quoted inside a message body and
    // inflated the count.
    const done = ackedAt(tail, f, closed);
    const heads = [...tail.matchAll(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from /gm)].filter(m => !done.has(m.index));
    pending += heads.length;
    for (const h of heads) {
      const ts = h[0].slice(3, 19);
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
  files = readDir(qdir).filter(f => fileRe.test(f));
  const texts = new Map();
  for (const f of files) { const t = readText(path.join(qdir, f)); if (t !== null) texts.set(f, t); }
  const idsIn = (t) => [...t.matchAll(BLOCK_ID_RE)].map(m => idOf(m[1]));
  if (typeof blockId === 'number' && ![...texts.values()].some(t => idsIn(t).includes(blockId))) {
    const hits = [...new Set([...texts.values()].flatMap(t => idsIn(t).filter(x => typeof x === 'string' && idN(x) === blockId)))];
    if (hits.length > 1) throw new Error(`block id ${blockId} is ambiguous in ${role}'s queue: ${hits.join(', ')} end in it; ack by the whole id`);
    if (hits.length === 1) blockId = hits[0];
  }
  const holders = [...texts].filter(([, text]) => idsIn(text).includes(blockId)).map(([f]) => f);
  return { blockId, qdir, files, holders };
}

/* The archived files of the role that hold a block. A queue file moves to queues/archive/ once it is
 * read through (rotateReadQueue), and what its reader was handed and did not ack goes with it: the
 * reader still acks it by its id. Only a whole id: a bare number is its own file's, and the archive
 * holds many. */
function archivedHolders(role, blockId, qdir) {
  if (typeof blockId === 'number') return [];
  const fileRe = roleFileRe(role);
  // a file moved on to cold is acked beside its old place: cold's files are never written again
  const dirs = [path.join(qdir, 'archive'), path.join(qdir, '..', 'cold', 'queues', 'archive')];
  return [...new Set(dirs.flatMap(dir => readDir(dir)
    .filter(f => fileRe.test(hubName(f)) || fileRe.test(hubName(f).replace(/\.\d+\.queue\.md$/, '.queue.md')))
    .filter(f => [...(readText(path.join(dir, f)) ?? '').matchAll(BLOCK_ID_RE)].some(m => idOf(m[1]) === blockId))
    .map(f => path.join('archive', hubName(f)))))];
}

/** Confirm that a delivered block was processed by the consumer.
 *  Writes "acked" to the blocks ack file. A block no reader was handed is closed all the same: it
 *  stops counting as waiting and is not handed out (see ackedBlocks). No "delivered" line is made up
 *  for it, which would say a reader got past every block above it (unreadLoad).
 *  Idempotent: acking an already-acked block is a no-op.
 *
 *  `id` is the header's: `pine-12`, or a bare number for a block from before 0.9.54. A bare number
 *  that no header holds is read as the one `<node>-<N>` id ending in it, as a task's is; with
 *  several, nothing is acked and the error names them.
 *  @returns {{ ok: true, id: number|string, status: string }} */
export function queueAck(role, id, { root, noAnswer = false, by = null } = {}) {
  const { blockId, qdir, files, holders: live } = findBlock(role, id, root);
  const holders = live.length ? live : archivedHolders(role, blockId, qdir);
  // a person's letter in a project's chat is closed by an answer there: an ack says only that it was read
  const r = root ?? resolveQueueRoot();
  if (noAnswer) closeLetter(r, role, blockId, by);
  const open = () => (letterOpen(r, role, blockId) ? { unanswered: `${role} is a project's chat and a person waits there: answer with hub queue send ${role} "...", or say it needs none (--no-answer, MCP no_answer)` } : {});
  // A bare id from before 0.9.54 is per file: "1" can be acked in one node's file and still
  // waiting in another's. Ack it in the first file that holds it and has not acked it; an id every
  // such file has acked is already done.
  for (const f of holders) {
    const af = acksPath(path.join(qdir, f));
    const acks = readAcks(af);
    if (acks.some(a => idOf(a.id) === blockId && a.status === 'acked')) continue;
    writeAck(af, blockId, 'acked');
    return { ok: true, id: blockId, status: 'acked', ...open() };
  }
  if (holders.length) return { ok: true, id: blockId, status: 'acked', ...open() }; // acked in every file that holds it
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
  if (holders.length) throw new Error(`block ${blockId} is already acked: there is nothing to put off`);
  // nothing is handed out of the archive: a time written there would never come
  if (archivedHolders(role, blockId, qdir).length)
    throw new Error(`block ${blockId} was read and its queue file is archived: it is not handed out again. Ack it, or send ${role} a new message for that time`);
  throw new Error(`block id ${blockId} not found in any queue file for role ${role}`);
}

/** Return blocks that have been delivered but not yet acked.
 *  @returns {{ blocks: Array<{id, status, ts, roleFile}>, total: number }} */
export function getUnacked(role, { root } = {}) {
  const r = root ?? resolveQueueRoot();
  const qdir = path.join(r, 'queues');
  const fileRe = roleFileRe(role);
  let files;
  files = readDir(qdir).filter(f => fileRe.test(f));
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
    if (!texts.has(b.roleFile)) texts.set(b.roleFile, readText(path.join(qdir, b.roleFile)) ?? '');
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
