/**
 * wait.mjs — waiting for real content, and handing an unhandled block out again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { startToken } from '../session.mjs';
import { parseTs } from '../base/env.mjs';
import { recordEnvObservation, clearEnvObservation } from '../core/env-checks.mjs';
import { readDir, readText, replaceFile, shareMode } from '../base/fs.mjs';
import { loadTasks } from '../core/tasks-store.mjs';
import { loadClaims, activeClaims, taskClaimArea } from '../core/claims-store.mjs';
import { eligibleOpen, byUrgency } from '../core/views-next.mjs';
import { taskTitle } from '../core/views-read.mjs';
import { acksPath, assertRole, assertSubscriber, nodeName, noteWaited, pidAlive, resolveQueueFile, resolveQueueRoot, roleFileRe, subscriberRoles } from './files.mjs';
import { publishPositions } from './marks.mjs';
import { ackedBlocks, blockStates, blocksIn, heldNow, readAcks, writeAck } from './blocks.mjs';
import { QueueStalled, cursorStalls, drainFile, markNotWritten } from './drain.mjs';
import { parseTaskRefs } from './policy.mjs';
import { recentBlocks } from './views.mjs';
import { takeLetters } from './letters.mjs';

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
 * @returns {Promise<{ changed: true, text: string } | { changed: false, duty?: object }>} duty: for the role on duty, the head of its list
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
  const files = readDir(qdir).filter(f => fileRe.test(f));
  const open = new Map(loadTasks().tasks.map(t => [String(t.id), t.status]));
  const out = [];
  const closed = ackedBlocks(r, role);
  for (const f of files) {
    const due = [...blockStates(readAcks(acksPath(path.join(qdir, f))))].filter(([id, e]) => !e.acked && !closed(f, id) && !heldNow(e) &&
      (e.until || (e.n < REDELIVER_MAX && e.last && e.last.holder && e.last.node === node && gone(e.last.holder))));
    if (!due.length) continue;
    const text = readText(path.join(qdir, f)) ?? '';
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
  // fromNow seeds the cursors at each file's current end, so the first wait blocks on what happens
  // next. Only the FIRST wait of a reader: a file that appears later (the first message of a new
  // device) is all news, and a cursor seeded at its end would lose that message without a trace.
  // The marker says the reader has begun; a reader from before the marker is told by its cursors.
  // An existing cursor is never rewound or skipped forward, or a restarted monitor would silently
  // drop whatever landed while it was down.
  if (fromNow) {
    fs.mkdirSync(stateDir, { recursive: true });
    const begun = path.join(stateDir, `${role}.begun`);
    const files = readDir(qdir).filter(x => fileRe.test(x));
    const cursor = (f) => path.join(stateDir, `${f}.offset`);
    if (!fs.existsSync(begun)) {
      if (!files.some(f => fs.existsSync(cursor(f)))) {
        for (const f of files) {
          let size = 0; try { size = fs.statSync(path.join(qdir, f)).size; } catch {}
          fs.writeFileSync(cursor(f), String(size), 'utf8'); shareMode(cursor(f));
        }
      }
      replaceFile(begun, '');
    }
  }
  const waiterFile = path.join(stateDir, `${role}.waiter`);

  const sourceFiles = () => {
    return readDir(qdir).filter(f => fileRe.test(f));
  };

  function writeWaiter() {
    fs.writeFileSync(waiterFile, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }), 'utf8');
    shareMode(waiterFile);
  }

  // A marker whose process is gone is litter, not a competitor: the `finally` below only runs on a
  // clean exit, so every killed session (a fleet respawn, a client restart) left one behind. Six sat
  // on two nodes on 2026-09-14, and each new waiter reported a conflict that did not exist. Clear it
  // here — the only place that already knows whether the pid is alive.
  const left = readText(waiterFile);
  try {
    const w = JSON.parse(left);
    if (w.pid !== process.pid && !pidAlive(w.pid)) { try { fs.unlinkSync(waiterFile); } catch {} }
  } catch { /* no marker or unreadable — fine */ }

  // Single-consumer guard: warn if a fresh, live competing waiter exists.
  let competitor = null;
  const other = readText(waiterFile);
  try {
    const w = JSON.parse(other);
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
  noteWaited(r, role, fanout ? subscriber : null);   // the session reads this queue from now on
  const reader = { role, sub: fanout ? subscriber : null, holder: fanout ? null : holder };
  // Never fatal: a mark that could not be written only leaves the other nodes' counts behind.
  try { publishPositions(qdir, stateDir, sourceFiles(), reader); } catch (e) { markNotWritten(e); }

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
        catch (e) { if (e && (e.name === 'QueueStalled' || e.name === 'HubReadError')) { stalled.push(e.file ? e : Object.assign(e, { file: e.path })); continue; } throw e; }
        if (t) parts.push(t);
      }
      // With `work`, the role's ready tasks are part of what wakes it: an unclaimed one means there
      // is something to do whether or not a message arrived — including after a turn that did
      // nothing with it, which is exactly the case where a consumed order used to be lost.
      // Nothing new on the shared cursor: a block handed out earlier and never acked comes again.
      let again = [];
      if (!parts.length && !fanout) { again = redeliver(role, r, holder); if (again.length) parts.push(again.map(a => a.text).join('\n')); }
      // what people wrote into the chats this role answers now; a tap of a broadcast answers nobody
      if (!fanout) parts.push(...takeLetters(r, role, { holder, gone: holderGone }));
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
      if (Date.now() >= deadline) return { changed: false, ...(fanout ? {} : (await import('../duty.mjs')).dutyHead(role)) };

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
    return readDir(qdir).filter(f => fileRe.test(f));
  };

  function parseFile(f) {
    const m = f.match(/^(.+?)(?:\.([^.]+))?\.queue\.md$/);
    return m ? { role: m[1], node: m[2] || null } : { role: f, node: null };
  }

  function writeWaiter() {
    fs.writeFileSync(waiterFile, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }), 'utf8');
    shareMode(waiterFile);
  }

  const last = readText(waiterFile);
  try {
    const w = JSON.parse(last);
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
        catch (e) { if (e && (e.name === 'QueueStalled' || e.name === 'HubReadError')) { stalled.push(e.file ? e : Object.assign(e, { file: e.path })); continue; } throw e; }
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
