/**
 * send.mjs — putting a block into a queue: the checks, the id, forwarding, replacing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HubReadError, readDir, readText, segmentBytes, shareMode, withLock } from '../base/fs.mjs';
import { now, escRe, parseTs } from '../base/env.mjs';
import { loadPresence, nodeKey, presenceAlive } from '../core/presence-presence.mjs';
import { ownerRoles, roleRegistry, refuseOffRole, rulesConfig } from '../core/rules-read.mjs';
import { answerLetters, hasChat, isLetter, isProjectChat, markAside } from './letters.mjs';
import { requireAuthor, assertProse } from '../base/guard.mjs';
import { touchPresenceIfOwner } from '../core/journal-write.mjs';
import { loadTasks } from '../core/tasks-store.mjs';
import { resolveTaskRef, setReportDelivery, setReportReplyAck, setReportOpenBlocks } from '../core/report-report.mjs';
import { appendWhole } from '../base/fs.mjs';
import {
  acksPath, archiveQueueFile, assertRole, listShards, nodeName, resolveQueueFile, resolveQueueRoot, roleFileRe, subscriberDirs, subscriberRoles, wantSync } from './files.mjs';
import { BLOCK_ID_RE, ID_FULL, blockStates, blocksIn, bodyOf, idCompare, idN, idOf, parseUntil, readAcks, refuseHeldBroadcast, urgentIn, writeAck, writeUrgent } from './blocks.mjs';
import { assertRoom, forOwner, parseTaskRefs, queueLimits, unreadLoad } from './policy.mjs';
import { ackRepliedBlocks, getUnacked, peekQueueDepthWithAcks, queueAck } from './ack.mjs';
import { everConsumedHere, fileEverRead, whereRead } from './inspect.mjs';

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
      n = Math.max(n, highestOwnN(readText(full) ?? '', nk));
      for (const a of readAcks(acksPath(full))) n = Math.max(n, ownN(a.id, nk));
    }
    // a file read through moves to the archive (rotateReadQueue); its ids are still this node's
    for (const adir of [path.join(qdir, 'archive'), path.join(root, 'cold', 'queues', 'archive')]) for (const f of readDir(adir)) {
      const full = path.join(adir, f);
      if (/\.queue\.md$/.test(f)) n = Math.max(n, highestOwnN(readText(full) ?? '', nk));
      else if (/\.acks$/.test(f)) for (const a of readAcks(full)) n = Math.max(n, ownN(a.id, nk));
    }
    return n;
  };
  try {
    fs.mkdirSync(path.dirname(counter), { recursive: true });
    return withLock(counter, () => {
      const last = parseInt(readText(counter) ?? '', 10);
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
    if (e && (e.code === 'HUB_BUSY' || e instanceof HubReadError)) throw e;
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
    const log = readAcks(acksPath(qfile));
    const states = blockStates(log);
    if ([...states.values()].some(e => !e.acked && e.until)) return null;
    // and an urgent one is repeated to its reader until acked, out of this file
    if ([...urgentIn(log)].some(id => !states.get(id)?.acked)) return null;
    return archiveQueueFile(root, name);
  } catch { return null; }
}

/* The block a send wrote, as its caller can name it: {file, id}. The id is the one in the block's
 * header (`pine-12`), the one a reader acks it by and `hub queue list` shows, so a sender can ack,
 * forward or quote its own message later. queueSend keeps returning the file, as it always did. */
export function queueSendBlock(role, text, { from, root, node, task, notBefore, urgent = false, aside = false } = {}) {
  // A queue block is a durable, mesh-synced write that says "from <sender>" forever —
  // so the sender is held to the same rule as every other author. This used to default
  // to 'unknown' (CLI) / 'mcp' (server): exactly the placeholders requireAuthor refuses
  // everywhere else, on the one durable channel that skipped the rule. The MCP floor
  // (HUBD_AGENT) fills an omitted `from` before it reaches here.
  const sender = requireAuthor(from, 'from');
  assertRole(role);
  // a role switched off reads nothing: every path that writes a block refuses here (see roleOffState)
  // a project's chat is not the role that once had its name
  const chat = isProjectChat(role);
  if (!chat) refuseOffRole(role, 'a queue message');
  const body = bodyOf(assertProse(String(text ?? '').trim(), 'message'));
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
  let floor = highestOwnN(readText(qfile) ?? '', nk);
  for (const a of readAcks(acksPath(qfile))) floor = Math.max(floor, ownN(a.id, nk));
  const blockId = `${nk}-${nextBlockN(r, nk, floor)}`;
  rotateReadQueue(r, role, qfile);
  // The task ref goes AFTER "from <sender>", so the header still matches the `## <ts> · from `
  // prefix every existing reader (peekQueueDepth, doctor, the archive) keys on.
  const ref = (task ?? '') !== '' ? ` · task #${String(task).trim()}` : '';
  const entry = `\n## ${ts} · from ${sender} · id ${blockId}${ref}\n${body}\n`;
  if (!chat) assertRoom(role, r, Buffer.byteLength(entry, 'utf8'), sender);   // a chat is read by people: never full

  // before the block itself: a reader that sees the block must already see that it waits
  if (until) writeAck(acksPath(qfile), blockId, 'deferred', { until, by: sender });
  if (urgent) writeUrgent(acksPath(qfile), blockId, sender);
  // before the block too: once it stands, the letters above it read as answered
  const talk = hasChat(role);
  if (talk && aside) markAside(r, qfile, blockId);
  const answers = talk && !aside && !isLetter({ id: blockId, from: sender }) ? answerLetters(r, role, sender) : [];
  appendWhole(qfile, entry);
  if (talk) wantSync(r);
  shareMode(qfile);          // a queue file another user must append to as well
  // A queue reply is the one write that never touches the journal, and it is exactly how an
  // owner answers a button — so presence would miss the human's most characteristic act.
  touchPresenceIfOwner(sender);
  return { file: qfile, id: blockId, ...(until ? { notBefore: until } : {}), ...(urgent ? { urgent: true } : {}), ...(answers.length ? { answers } : {}) };
}

/** Append a message to a role's queue; returns the queue file it went to. */
export function queueSend(role, text, opts = {}) { return queueSendBlock(role, text, opts).file; }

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
  names = readDir(qdir);
  const esc = escRe(role);
  for (const f of names.filter(n => new RegExp(`^${esc}(\\.[^.]+)?\\.acks$`).test(n))) {
    try {
      const fd = fs.openSync(path.join(qdir, f), 'r'); const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4096); const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
      for (const l of buf.toString('utf8').split('\n')) { try { const j = JSON.parse(l); if (j && j.status && j.ts) seen(parseTs(j.ts).getTime()); } catch {} }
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
    files = readDir(path.join(r, 'queues')).filter(f => roleFileRe(name).test(f));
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
  const files = readDir(qdir).filter(f => fileRe.test(f));
  const held = [];                 // every block of the role's queue: { file, block }
  const ackedIn = new Map();       // file -> ids with an "acked" line
  const ackedAny = new Set();
  for (const f of files) {
    const text = readText(path.join(qdir, f)) ?? '';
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
  const files = readDir(qdir).filter(f => fileRe.test(f));
  const out = [];
  for (const f of files) {
    const text = readText(path.join(qdir, f)) ?? '';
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

export function queueSendChecked(role, text, { from, root, task, remote = false, newReader = false, replaces, notBefore, ownerClass, urgent = false, aside = false } = {}) {
  const r = root ?? resolveQueueRoot();
  assertRole(role);   // a name that is no role is refused as such, before anything is said of its reader
  const chat = isProjectChat(role);   // read by people and by whoever answers there: never without a reader
  if (!chat) refuseOffRole(role, 'a queue message');   // before --new-reader: a switched-off role is no new reader either
  if (notBefore != null) { notBefore = parseUntil(notBefore); refuseHeldBroadcast(role, r); }   // before anything is written
  if (task != null && task !== '' && String(text ?? '').length > TASK_MSG_MAX)
    throw Object.assign(new Error(`a message about task #${task} is ${String(text).length} characters, ${TASK_MSG_MAX} at most: ` +
      `the task holds the text. Append what is new to the task (hub_task_update, the old text whole and the addition after it), ` +
      `and send ${role} the id with one line of what to do.`), { code: 'too-long' });
  if (!newReader && !chat) { const gone = queueReaderGone(role, { root: r }); if (gone) throw noReaderError(role, gone); }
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
  const { file, id, answers } = queueSendBlock(role, text, { from, root: r, task, notBefore, urgent, aside });
  if (chat) return { ...(remote ? {} : { file }), id, chat: role, ...(answers ? { answers } : {}), ...(task != null && task !== '' ? { task, taskKnown } : {}) };
  const replaced = [], replaceFailed = [];
  for (const old of replacing?.pending || []) {
    try { queueAck(role, old, { root: r }); replaced.push(old); } catch (e) { replaceFailed.push({ id: old, error: e.message }); }
  }
  const replaceInfo = { ...(notBefore ? { notBefore } : {}), ...(urgent ? { urgent: true } : {}), ...(replaced.length ? { replaced } : {}), ...(replaceFailed.length ? { replaceFailed } : {}) };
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
    hasQueue = readDir(qdir).some(f => f === `${role}.queue.md` || (f.startsWith(role + '.') && f.endsWith('.queue.md')));
    if (!reg.has(role) && !hasQueue) return { ok: false, why: 'no role card and no queue by that name' };
    // a long report about a task is sent as its head and a pointer to the journal, the rule above
    const body = task != null && task !== '' && text.length > TASK_MSG_MAX ? text.slice(0, TASK_MSG_MAX - 60) + '… (the whole report is in the journal)' : text;
    queueSendChecked(role, body, { from, root, task });
    return { ok: true, role };
  } catch (e) { return { ok: false, why: String(e.message || e).split('\n')[0].slice(0, 160) }; }
});
