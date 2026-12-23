/**
 * views.mjs — what the CLI and the MCP server both answer: owner items, brief, noise.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ownerRoles } from '../core/rules-read.mjs';
import { parseTs } from '../base/env.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { runBrief } from '../core/views-session.mjs';
import { ownerWaiting } from '../core/views-next.mjs';
import { sinceToMs, journalEntries, cardLogEntries, reflectLocalEntries } from '../core/journal-read.mjs';
import { SHARD_RE, listShards, readCursor, readTail, resolveQueueRoot } from './files.mjs';
import { ID_FULL, ackedAt, ackedBlocks, blocksIn, idOf } from './blocks.mjs';
import { marksFor, readMarks, readPosition } from './marks.mjs';
import { queueSendChecked } from './send.mjs';
import { queueSummaryForBrief, transportHealth } from './inspect.mjs';
import { readDir, readText } from '../base/fs.mjs';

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
    const full = path.join(qdir, f), offFile = path.join(stateDir, `${f}.offset`);
    let text;
    try {
      const size = fs.statSync(full).size;
      const { off } = readPosition(full, size, fs.existsSync(offFile) ? readCursor(offFile).off : null, marksFor(readMarks(qdir, role), f));
      if (size <= off) continue;
      text = readTail(full, off, size);
    } catch { continue; }
    const done = ackedAt(text, f, ackedBlocks(r, role));

    // The full header, block id included: without the id every block written since ids exist
    // matched nothing here, and the owner's list went empty while the count said there was work.
    for (const h of blocksIn(text)) {
      if (done.has(h.at)) continue;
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
  files = readDir(qdir).filter(f => f.endsWith('.queue.md'));
  const hits = [];
  for (const f of files) {
    const text = readText(path.join(qdir, f)) ?? '';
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
  for (const f of readDir(qdir).filter(f => f.endsWith('.queue.md'))) {
    const t = readText(path.join(qdir, f)) ?? '';
    for (const m of t.matchAll(/^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · from /gm)) if (parseTs(m[1]).getTime() >= sinceMs) messages++;
  }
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
