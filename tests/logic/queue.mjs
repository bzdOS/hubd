// queue.mjs — queues: depth, buttons, ghosts, task refs, the ledger, spellings, a role's work, two readers, acks, the CLI
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execSync } from 'node:child_process';
import { REPO, ok, mktmp, run, cli, T0, core, queueLib, done, reap } from './_h.mjs';

// ── queue-depth peek: non-consuming, mesh-safe ──
const qRoot1 = mktmp();
const qdir1 = path.join(qRoot1, 'queues'), stateDir1 = path.join(qRoot1, '.qstate');
fs.mkdirSync(qdir1, { recursive: true }); fs.mkdirSync(stateDir1, { recursive: true });
const qfile1 = path.join(qdir1, 'hubd.testnode.queue.md');
const msg1 = '\n## 2026-01-01 10:00 · from orchestrator\nfirst message\n';
fs.writeFileSync(qfile1, msg1);
fs.writeFileSync(path.join(stateDir1, 'hubd.testnode.queue.md.offset'), String(Buffer.byteLength(msg1)));   // first message already consumed
const msg2 = '\n## 2026-01-01 11:00 · from orchestrator\nsecond message\n';
fs.appendFileSync(qfile1, msg2);
const depth1 = queueLib.peekQueueDepth('hubd', { root: qRoot1 });
ok(depth1.pending === 1, `peekQueueDepth: counts only the unread message (got ${depth1.pending})`);
ok(depth1.oldestWaiting === '2026-01-01 11:00', `peekQueueDepth: oldestWaiting is the unread one's timestamp (got ${depth1.oldestWaiting})`);
const offsetBefore = fs.readFileSync(path.join(stateDir1, 'hubd.testnode.queue.md.offset'), 'utf8');
queueLib.peekQueueDepth('hubd', { root: qRoot1 });   // call again
ok(fs.readFileSync(path.join(stateDir1, 'hubd.testnode.queue.md.offset'), 'utf8') === offsetBefore, 'peekQueueDepth: never advances the offset (non-consuming, does not steal from the real consumer)');
fs.rmSync(qRoot1, { recursive: true, force: true });

// ── queueSummaryForBrief: cross-references presence, drops idle/unknown roles ──
const qRoot2 = mktmp();
core.setHubBase(qRoot2); core.ensureHubDirs();
fs.mkdirSync(path.join(qRoot2, 'queues'), { recursive: true });
fs.writeFileSync(path.join(qRoot2, 'queues', 'busyrole.node1.queue.md'), '\n## 2026-02-02 09:00 · from orchestrator\nsomething\n');
fs.writeFileSync(path.join(qRoot2, 'queues', 'idlerole.node1.queue.md'), '');   // exists, nothing pending, no presence -> dropped
core.runHeartbeat({ agent: 'agent-busy', role: 'busyrole' });
const summary = queueLib.queueSummaryForBrief({ root: qRoot2 });
ok(summary.length === 1 && summary[0].role === 'busyrole', `queueSummaryForBrief: only the role with something waiting shows up (got ${JSON.stringify(summary)})`);
core.runHeartbeat({ agent: 'agent-idle', role: 'idlerole' });
ok(!queueLib.queueSummaryForBrief({ root: qRoot2 }).some(x => x.role === 'idlerole'), 'queueSummaryForBrief: a present role with nothing waiting is left out');
const briefText = cli(['brief'], { env: { HUBD_DIR: qRoot2 } }).out;
ok(/1 queued for busyrole/.test(briefText) && !/queued for idlerole|0 queued/.test(briefText), `brief: no line for a role with zero waiting (${briefText})`);
ok(summary[0].pending === 1 && summary[0].lastSeen === core.readPresenceRecord('agent-busy').last_seen, 'queueSummaryForBrief: pending count + presence last-seen cross-referenced by role');
fs.rmSync(qRoot2, { recursive: true, force: true });

// ── buttons: owner-roles.json + queue-depth isButton/ageDays + buttonsSummary ──
const btnRoot1 = mktmp();
core.setHubBase(btnRoot1); core.ensureHubDirs();
ok(core.ownerRoles().length === 0, 'ownerRoles: empty by default (no owner-roles.json)');
fs.writeFileSync(path.join(btnRoot1, 'owner-roles.json'), JSON.stringify(['alice', 42, '', 'boss']));
ok(JSON.stringify(core.ownerRoles()) === JSON.stringify(['alice', 'boss']), `ownerRoles: reads the file, drops non-string/empty entries (got ${JSON.stringify(core.ownerRoles())})`);

fs.mkdirSync(path.join(btnRoot1, 'queues'), { recursive: true });
const oldTs = '2020-01-01 00:00';
fs.writeFileSync(path.join(btnRoot1, 'queues', 'alice.node1.queue.md'), `\n## ${oldTs} · from agent\nsign this contract\n`);
fs.writeFileSync(path.join(btnRoot1, 'queues', 'dev.node1.queue.md'), '\n## 2026-01-01 00:00 · from orchestrator\nfix the bug\n');
const rows1 = queueLib.queueSummaryForBrief({ root: btnRoot1 });
const aliceRow = rows1.find(r => r.role === 'alice');
const devRow = rows1.find(r => r.role === 'dev');
ok(aliceRow && aliceRow.isButton === true, 'queueSummaryForBrief: owner role flagged isButton');
ok(devRow && devRow.isButton === false, 'queueSummaryForBrief: non-owner role is not a button');
ok(aliceRow.ageDays >= 2000, `queueSummaryForBrief: ageDays computed from a 2020 timestamp (got ${aliceRow.ageDays})`);

const btnSum1 = queueLib.buttonsSummary(rows1);
ok(btnSum1.count === 1 && btnSum1.items.length === 1 && btnSum1.items[0].role === 'alice', `buttonsSummary: counts only button rows with pending>0 (got ${JSON.stringify(btnSum1)})`);
ok(btnSum1.oldestDays === aliceRow.ageDays, 'buttonsSummary: oldestDays matches the button row age');

// a button role with nothing pending contributes nothing
fs.writeFileSync(path.join(btnRoot1, 'queues', 'boss.node1.queue.md'), '');
const rows2 = queueLib.queueSummaryForBrief({ root: btnRoot1 });
const btnSum2 = queueLib.buttonsSummary(rows2);
ok(btnSum2.count === 1, `buttonsSummary: an empty owner queue does not inflate the count (got ${btnSum2.count})`);

/* ── OQI: what is waiting, not how many bytes ──
 * The count was right and useless — finding out WHAT was waiting meant opening the file and
 * scrolling past two months of blocks, which is the friction that let the items rot. */
const oqi1 = queueLib.ownerQueueItems({ root: btnRoot1 });
ok(oqi1.length === 1 && oqi1[0].role === 'alice' && oqi1[0].from === 'agent',
  `ownerQueueItems: one row per pending block in an owner queue (got ${JSON.stringify(oqi1)})`);
ok(oqi1[0].subject === 'sign this contract',
  `ownerQueueItems: the subject is the block's first line — the convention senders already use (got ${JSON.stringify(oqi1[0].subject)})`);
ok(oqi1[0].ageDays >= 2000 && oqi1[0].ts === oldTs, 'ownerQueueItems: age comes from the block header, not the file mtime');
ok(!oqi1.some(r => r.role === 'dev'), 'ownerQueueItems: a non-owner role is not an owner item');

// A task ref in the header is carried through, and the header shape is the one peekQueueDepth
// counts — so the list and the count can never disagree about what is pending.
fs.appendFileSync(path.join(btnRoot1, 'queues', 'alice.node1.queue.md'),
  '\n## 2026-03-04 05:06 · from planner · task #77\nBUTTON: ship it?\nmore body\n');
const oqi2 = queueLib.ownerQueueItems({ root: btnRoot1 });
ok(oqi2.length === 2 && oqi2[1].task === '77' && oqi2[1].subject === 'BUTTON: ship it?',
  `ownerQueueItems: task ref parsed, body's first line is the subject (got ${JSON.stringify(oqi2[1])})`);
ok(oqi2[0].ts < oqi2[1].ts, 'ownerQueueItems: oldest first — that is what a queue is');
ok(queueLib.peekQueueDepth('alice', { root: btnRoot1 }).pending === oqi2.length,
  'ownerQueueItems: agrees with peekQueueDepth about how many are pending');
// What queueSend writes today: a block id between the sender and the task ref.
queueLib.queueSend('alice', 'BUTTON: renew the domain?', { from: 'planner', root: btnRoot1, node: 'node1', task: '78' });
const oqi3 = queueLib.ownerQueueItems({ root: btnRoot1 });
ok(oqi3.length === 3 && oqi3[2].task === '78' && oqi3[2].from === 'planner' && oqi3[2].subject === 'BUTTON: renew the domain?',
  `ownerQueueItems: a block with an id in its header is listed, sender and task intact (got ${JSON.stringify(oqi3[2])})`);

/* Reading a queue to LOOK at it must not consume it — this project has already had that bug. */
const oqiOffBefore = fs.existsSync(path.join(btnRoot1, '.qstate', 'alice.node1.queue.md.offset'));
queueLib.ownerQueueItems({ root: btnRoot1 });
ok(!oqiOffBefore && !fs.existsSync(path.join(btnRoot1, '.qstate', 'alice.node1.queue.md.offset')),
  'ownerQueueItems: moves no cursor and creates no offset — looking is not consuming');

// Already-delivered blocks are past the cursor and are not waiting on anybody.
fs.mkdirSync(path.join(btnRoot1, '.qstate'), { recursive: true });
fs.writeFileSync(path.join(btnRoot1, '.qstate', 'alice.node1.queue.md.offset'),
  String(fs.statSync(path.join(btnRoot1, 'queues', 'alice.node1.queue.md')).size));
ok(queueLib.ownerQueueItems({ root: btnRoot1 }).length === 0,
  'ownerQueueItems: a queue read to the byte has nothing waiting');
fs.rmSync(btnRoot1, { recursive: true, force: true });

/* ── OW: the buttons that were actually rotting ──
 * The spec was aimed at the owner queue. Measured, that queue was empty; 31 of 143 open tasks
 * belonged to the owner, oldest 80 days, four past deadline. Different surface, same rot. */
const owRoot = mktmp();
core.setHubBase(owRoot); core.ensureHubDirs();
fs.writeFileSync(path.join(owRoot, 'owner-roles.json'), JSON.stringify(['boss']));
const owToday = '2026-06-10';
const owTasks = [
  { id: 1, status: 'open', assignee: 'boss', project: 'p', created: '2026-04-01 09:00', deadline: '2026-05-01', text: 'decide the thing' },
  { id: 2, status: 'open', owner_kind: 'human', project: 'p', created: '2026-06-01 09:00', text: 'sign' },
  { id: 3, status: 'open', assignee: 'dev', project: 'p', created: '2026-01-01 09:00', text: 'agent work' },
  { id: 4, status: 'done', assignee: 'boss', project: 'p', created: '2026-01-01 09:00', text: 'already decided' },
  { id: 5, status: 'open', assignee: 'boss', project: 'p', text: 'no created stamp' },
];
const ow1 = core.ownerWaiting(owTasks, { today: owToday });
ok(ow1.count === 3, `ownerWaiting: owner_kind OR an assignee in owner-roles, open only (got ${ow1.count})`);
ok(ow1.overdue === 1 && ow1.items.find(r => r.id === 1).overdueDays === 40,
  `ownerWaiting: counts how far past the deadline, not just that it passed (got ${JSON.stringify(ow1.items.find(r => r.id === 1))})`);
ok(ow1.unknownAge === 1 && ow1.items[ow1.items.length - 1].ageDays === null,
  'ownerWaiting: a task with no created stamp is counted but its age is unknown, never guessed as 0');
ok(ow1.oldestDays === ow1.items[0].ageDays && ow1.items[0].id === 1,
  'ownerWaiting: oldest first, and oldestDays ignores the unstamped rows rather than reading them as new');
ok(core.ownerWaiting(owTasks, { today: owToday, limit: 1 }).items.length === 1 &&
   core.ownerWaiting(owTasks, { today: owToday, limit: 1 }).count === 3,
  'ownerWaiting: the limit cuts the list, never the count');
fs.rmSync(owRoot, { recursive: true, force: true });

/* ── LR: the two card checks, and the review that carries them ── */
const lrRoot = mktmp();
core.setHubBase(lrRoot); core.ensureHubDirs();
fs.writeFileSync(path.join(lrRoot, 'projects', 'titleonly.md'), '# titleonly v1\n');
fs.writeFileSync(path.join(lrRoot, 'projects', 'nodigest.md'),
  '# nodigest\n\n## Next step\nsomething real\n\n## Gates\nby 2026-01-01\n');
fs.writeFileSync(path.join(lrRoot, 'projects', 'fine.md'),
  '# fine\n\n- synced: 2026-06-01 10:00\n\n## Next step\nall good\n');
const lr1 = core.runLint({});
const lrIds = lr1.findings.map(f => f.id + ':' + f.project);
ok(lrIds.includes('card-empty:titleonly'),
  `runLint: a card that is a title and nothing else is a finding (got ${JSON.stringify(lrIds)})`);
ok(lrIds.includes('card-without-digest:nodigest'),
  'runLint: a real card with no digest line is unchecked by every freshness check, and says so');
ok(!lrIds.includes('card-without-digest:titleonly'),
  'runLint: an empty card is not also told it lacks a digest — one remedy per card');
ok(!lrIds.some(x => x.endsWith(':fine')), 'runLint: a card with a digest and sections is clean');
{
  // Laws are never rotated and every role reads them: past 8 KB, lint says so.
  const law = (i) => `- 2026-11-0${1 + (i % 9)} 10:00 (head): rule number ${i} says to do the ${'thing '.repeat(12).trim()} before the next step`;
  const card = (n) => `# lawful\n\n- synced: 2026-06-01 10:00\n\n## Laws\n\n${Array.from({ length: n }, (_, i) => law(i)).join('\n')}\n`;
  fs.writeFileSync(path.join(lrRoot, 'projects', 'lawful.md'), card(40));
  const few = core.runLint({ projects: ['lawful'] }).findings.filter(f => f.id === 'laws-too-long');
  fs.writeFileSync(path.join(lrRoot, 'projects', 'lawful.md'), card(120));
  const many = core.runLint({ projects: ['lawful'] }).findings.filter(f => f.id === 'laws-too-long');
  ok(few.length === 0 && many.length === 1 && /lawful has 120 laws, \d+\.\d KB, over 8 KB/.test(many[0].what) && /hub reflect --retire <id>/.test(many[0].fix),
    `runLint: Laws past 8 KB are a finding that says how to retire one (${many[0] && many[0].what})`);
  ok(/over 8 KB \(the default\)/.test(many[0].what), 'runLint: and names the ceiling and where it came from');
  // a hub that keeps its laws on purpose declares the ceiling in rules.json, and lint reads it
  const rules = path.join(lrRoot, 'rules.json');
  fs.writeFileSync(rules, JSON.stringify({ laws: { 'law-cost': { text: 'laws cost every session', threshold_kb: 8, threshold_kb_dense: 32, dense_projects: ['lawful'] } } }));
  const dense = core.runLint({ projects: ['lawful'] }).findings.filter(f => f.id === 'laws-too-long');
  ok(dense.length === 0, 'runLint: a dense project under its declared 32 KB is quiet');
  fs.writeFileSync(rules, JSON.stringify({ laws: { 'law-cost': { threshold_kb: 12 } } }));
  const twelve = core.runLint({ projects: ['lawful'] }).findings.filter(f => f.id === 'laws-too-long');
  ok(twelve.length === 1 && /over 12 KB \(rules\.json laws\['law-cost'\]\.threshold_kb\)/.test(twelve[0].what),
    `runLint: a declared ceiling is used and named (${twelve[0] && twelve[0].what})`);
  fs.rmSync(rules);
  fs.rmSync(path.join(lrRoot, 'projects', 'lawful.md'));
}
ok(lr1.findings.find(f => f.id === 'card-empty').law && lr1.findings.find(f => f.id === 'card-empty').lawDeclared === false,
  'runLint: a new finding still quotes a rule, and admits the rule is the engine\'s own');

// One per KIND: a plain top-N filled itself with three copies of one rule and pushed the other
// kinds off the list, which teaches its reader less than three different rules would.
fs.writeFileSync(path.join(lrRoot, 'projects', 'titleonly2.md'), '# titleonly2\n');
fs.writeFileSync(path.join(lrRoot, 'projects', 'nodigest2.md'),
  '# nodigest2\n\n## Next step\nalso real\n');
const lrRev = core.runReview({ limit: 2 });
ok(lrRev.total === 4 && lrRev.kinds === 2, `runReview: totals count instances, kinds count rules (got ${JSON.stringify({ t: lrRev.total, k: lrRev.kinds })})`);
ok(lrRev.findings.length === 2 && new Set(lrRev.findings.map(f => f.id)).size === 2,
  'runReview: one finding per kind, so a repeated rule cannot crowd out the others');
ok(lrRev.findings.every(f => f.alsoLikeThis === 1),
  `runReview: says how many more of the same kind it did not print (got ${JSON.stringify(lrRev.findings.map(f => f.alsoLikeThis))})`);
ok(core.runReview({ limit: 1 }).hint === '3 more finding(s) in 1 further kind(s) — hub lint / hub audit for all of them',
  `runReview: a short list says so, in both instances and kinds (got ${JSON.stringify(core.runReview({ limit: 1 }).hint)})`);
ok(core.runReview({ limit: 0 }).findings.length === 0 && core.runReview({ limit: 0 }).total === 4,
  'runReview: limit 0 turns the block off without blinding the count');

/* It files NOTHING. The spec wanted a finding older than 7 days applied automatically under
 * "auditor-ambient" — an agent writing a verdict nobody reached. hub audit --apply still files,
 * with a caller's name on it; the passenger only reports. */
const lrTasksBefore = core.loadTasks().tasks.length;
core.runReview({ limit: 3 });
core.runBrief({});
ok(core.loadTasks().tasks.length === lrTasksBefore,
  'runReview: rides on brief and files nothing — an unanswered finding is not thereby decided');
const lrBrief = core.runBrief({});
ok(lrBrief.review && lrBrief.review.total === 4, 'runBrief: carries the review block on a call somebody was going to make anyway');
fs.rmSync(lrRoot, { recursive: true, force: true });

// ── ghost queues: never consumed, never deleted ──
const QG = mktmp();
fs.mkdirSync(path.join(QG, 'queues'), { recursive: true });
fs.mkdirSync(path.join(QG, '.qstate'), { recursive: true });
fs.writeFileSync(path.join(QG, 'owner-roles.json'), '["boss"]');
const oldMsg = '\n## 2026-01-02 10:00 · from alice\nancient\n';
fs.writeFileSync(path.join(QG, 'queues', 'ghost.n1.queue.md'), oldMsg);
fs.writeFileSync(path.join(QG, 'queues', 'live.n1.queue.md'), oldMsg);
fs.writeFileSync(path.join(QG, '.qstate', 'live.n1.queue.md.offset'), '0');   // a registered consumer that has not drained yet
fs.writeFileSync(path.join(QG, 'queues', 'boss.n1.queue.md'), oldMsg);
fs.mkdirSync(path.join(QG, '.qstate', '__watchall__'), { recursive: true });
fs.writeFileSync(path.join(QG, '.qstate', '__watchall__', 'tapped.n1.queue.md.offset'), '5');
fs.writeFileSync(path.join(QG, 'queues', 'tapped.n1.queue.md'), oldMsg);
core.setHubBase(QG); core.ensureHubDirs();   // ownerRoles() reads HUB
const inv = queueLib.queueInventory({ root: QG, days: 30 });
const byFile = Object.fromEntries(inv.map(x => [x.file, x]));
ok(byFile['ghost.n1.queue.md'].ghost === true, 'queue gc: a never-consumed old queue is a ghost');
ok(byFile['live.n1.queue.md'].ghost === false, 'queue gc: a queue with a cursor is spared');
ok(byFile['boss.n1.queue.md'].ghost === false, 'queue gc: a human owner queue is spared (a person reads it as a file)');
ok(byFile['tapped.n1.queue.md'].ghost === true, 'queue gc: a __watchall__ tap does not count as having consumed it');
/* ── work dispatched to nobody ──
 * `ghost` needs 30 days, which is right for "archive this" and useless for "did anything
 * happen". A task sent to a role with no consumer running reports success, and the hub looks
 * busy while nothing is happening: two roles on one hub were sent work twice in an afternoon
 * and it just sat, noticed hours later only because a third agent wrote "REPEATED ESCALATION"
 * in prose. So the same predicate without the age gate, reported separately. */
const strandNow = '\n## ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' · from alice\nfresh work\n';
fs.writeFileSync(path.join(QG, 'queues', 'nobodyhome.n1.queue.md'), strandNow);
fs.writeFileSync(path.join(QG, 'queues', 'empty.n1.queue.md'), '');
const stranded = queueLib.strandedQueues({ root: QG, days: 30 });
const strandedRoles = stranded.map(x => x.role);
ok(strandedRoles.includes('nobodyhome'),
  `strandedQueues: fresh messages with no consumer and no presence are reported at once (got ${strandedRoles.join(', ')})`);
ok(!strandedRoles.includes('live'),
  'strandedQueues: a queue with a cursor is not stranded — something is reading it');
ok(!strandedRoles.includes('boss'),
  'strandedQueues: an owner button is not stranded — a person is meant to be the slow part');
ok(!strandedRoles.includes('empty'),
  'strandedQueues: an empty file holds no message, so there is nothing to strand');
ok(!strandedRoles.includes('ghost'),
  'strandedQueues: an old one belongs to queue gc, not here — the two lists never double-count');
/* One number covered two unrelated situations. 2811 messages "nothing here has taken" reads as
 * 2811 dropped pieces of work; 2718 of them were in queues written to within the day, which a dead
 * role does not do — and a reader on a hubd from before read marks leaves nothing in the mesh, so a
 * queue fed here and drained on such a node looks from here exactly like one addressed to nobody.
 * Split on the one local piece of evidence: is anything still ARRIVING. */
fs.writeFileSync(path.join(QG, 'queues', 'wentquiet.n1.queue.md'),
  '\n## ' + new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 16).replace('T', ' ') + ' · from alice\nold work\n');
const strandDoc = run('doctor', { HUBD_DIR: QG, HUBD_TEAM_DIR: QG });
ok(/1 message\(s\) in 1 queue\(s\) nobody took, and nothing new has arrived in 7d {2}WARNING/.test(strandDoc.out),
  'doctor: a queue that has gone quiet with work still in it is the one that warns');
ok(/1 message\(s\) in 1 queue\(s\) no node has read, still being written to/.test(strandDoc.out) &&
   /NOT a backlog yet/.test(strandDoc.out),
  'doctor: a queue still being fed is reported as unverifiable from here, not as dropped work');
/* The claim has to be bounded. Presence is not mesh-synced, and a reader on a hubd from before read
 * marks keeps its cursor on its own node — and the numbers really did diverge: 473 messages looked
 * untaken from a laptop, 53 from the node whose consumers held the cursors. Printing the caveat is
 * what keeps the line honest. */
ok(/presence is node-local, and a reader on a hubd from before read marks/.test(strandDoc.out),
  'doctor: and says out loud what a node still cannot see from here');
ok(!/and \d+ more/.test(strandDoc.out.split('nobody took')[1].split('still being written to')[0]),
  'doctor: the quiet list is printed whole — it was the decidable tail that used to be truncated');
fs.rmSync(path.join(QG, 'queues', 'nobodyhome.n1.queue.md'));
fs.rmSync(path.join(QG, 'queues', 'wentquiet.n1.queue.md'));
fs.rmSync(path.join(QG, 'queues', 'empty.n1.queue.md'));

/* ── a purged queue must not re-deliver what survived it ──
 * Cursors are byte offsets, and a shrunken file used to reset them to 0 — right for a file that
 * was RECREATED, wrong for one that was PURGED. Purging is routine: two commits on one mesh
 * removed 15531 and 13422 lines of consumed messages, because the files had grown past fifteen
 * thousand lines and hubd has no compaction. Every surviving block was then delivered again,
 * silently, to workers whose contract is at-most-once. See docs/queue-invariant.md. */
const WM = mktmp();
fs.mkdirSync(path.join(WM, 'queues'), { recursive: true });
fs.mkdirSync(path.join(WM, '.qstate'), { recursive: true });
const wmQ = path.join(WM, 'queues', 'w.n1.queue.md');
const wmOff = path.join(WM, '.qstate', 'w.n1.queue.md.offset');
const blk = (ts, txt) => `\n## ${ts} · from alice\n${txt}\n`;
fs.writeFileSync(wmQ, blk('2026-09-01 10:00', 'one') + blk('2026-09-01 10:01', 'two'));
const wmFirst = await queueLib.queueWait('w', { timeout: 0, root: WM });
ok(wmFirst.changed && /one/.test(wmFirst.text) && /two/.test(wmFirst.text),
  'watermark: a first drain delivers everything');
const wmCur = fs.readFileSync(wmOff, 'utf8');
ok(/^\d+\n## 2026-09-01 10:01 · from alice\n?$/.test(wmCur),
  `cursor file: offset on line 1, the last delivered header on line 2 (got ${JSON.stringify(wmCur)})`);
/* Format-compatible on purpose: every existing reader does parseInt(trim(contents)), parseInt
 * stops at the first non-digit, so an older hubd on the same node still reads the offset. */
ok(parseInt(wmCur.trim(), 10) === fs.statSync(wmQ).size,
  'cursor file: an old reader parseInt()s it to exactly the byte offset, ignoring the watermark');

// PURGE: drop the first block, keep the second — the watermark is still in the file.
const wmEnd = fs.statSync(wmQ).size;
fs.writeFileSync(wmQ, blk('2026-09-01 10:01', 'two'));
ok(!(await queueLib.queueWait('w', { timeout: 0, root: WM })).changed,
  'watermark: after a purge that kept the last delivered block, nothing is re-delivered');
ok(parseInt(fs.readFileSync(wmOff, 'utf8').trim(), 10) === wmEnd,
  'watermark: and the cursor is not sent back to 0: with nothing past the watermark, it stays where it was');
fs.appendFileSync(wmQ, blk('2026-09-01 10:02', 'three'));
const wmNext = await queueLib.queueWait('w', { timeout: 0, root: WM });
ok(wmNext.changed && /three/.test(wmNext.text) && !/two/.test(wmNext.text),
  'watermark: the next append is delivered, and only it');

// PURGE PAST the watermark: it went too, so every remaining block postdates it.
fs.writeFileSync(wmQ, blk('2026-09-01 11:00', 'later'));
const wmAfter = await queueLib.queueWait('w', { timeout: 0, root: WM });
ok(wmAfter.changed && /later/.test(wmAfter.text),
  'watermark: when the watermark itself was purged, what remains is newer and IS delivered');

/* A repeated header is possible — timestamps are minute-resolution, so one sender can write two
 * identical ones. Take the LAST, erring toward delivering less rather than twice. */
fs.writeFileSync(wmQ, blk('2026-09-02 09:00', 'dup') + blk('2026-09-02 09:00', 'dup'));
fs.writeFileSync(wmOff, `${fs.statSync(wmQ).size}\n## 2026-09-02 09:00 · from alice\n`);
fs.writeFileSync(wmQ, blk('2026-09-02 09:00', 'dup') + blk('2026-09-02 09:00', 'dup') + blk('2026-09-02 09:05', 'new'));
fs.writeFileSync(wmOff, `999999\n## 2026-09-02 09:00 · from alice\n`);
const wmDup = await queueLib.queueWait('w', { timeout: 0, root: WM });
ok(!wmDup.changed || !/dup/.test(wmDup.text),
  'watermark: a repeated header resolves to its LAST occurrence, so nothing already seen repeats');

/* A cursor written before 0.9.9 has no watermark. Behaviour is unchanged — reset to 0 — but it is
 * now disclosed instead of silent, because there is genuinely no information to do better with. */
fs.writeFileSync(wmQ, blk('2026-09-03 08:00', 'legacy-a') + blk('2026-09-03 08:01', 'legacy-b'));
fs.writeFileSync(wmOff, '999999');
const trims = queueLib.outOfBandTrims({ root: WM });
ok(trims.length === 1 && trims[0].file === 'w.n1.queue.md' && trims[0].hasMark === false,
  `outOfBandTrims: a cursor past the end of its file is found, and its missing watermark noted (got ${JSON.stringify(trims)})`);
const wmLegacy = await queueLib.queueWait('w', { timeout: 0, root: WM });
ok(wmLegacy.changed && /legacy-a/.test(wmLegacy.text),
  'watermark: with no watermark there is nothing to do better than restart from 0');
ok(queueLib.outOfBandTrims({ root: WM }).length === 0,
  'outOfBandTrims: a healthy cursor is not reported');
const wmDoc = run('doctor', { HUBD_DIR: WM, HUBD_TEAM_DIR: WM });
fs.writeFileSync(wmOff, '999999');
ok(/trimmed outside hubd {2}WARNING/.test(run('doctor', { HUBD_DIR: WM, HUBD_TEAM_DIR: WM }).out),
  'doctor: names queue files trimmed outside hubd');
ok(/NO watermark — will restart from 0/.test(run('doctor', { HUBD_DIR: WM, HUBD_TEAM_DIR: WM }).out),
  'doctor: and says which of them will re-deliver, rather than letting it happen quietly');
fs.rmSync(WM, { recursive: true, force: true });

/* ── a failed merge in the hub must not re-deliver ──
 * A sync merged in the live hub dir and stopped on a conflict in other files. While the merge stood
 * open, the queue file held the other side's version, one block longer, and a reader took that
 * block; the abort put the shorter version back, the watermark was not in it, and the cursor fell
 * to 0: the worker got its whole queue again, on every failed run. Here git does the merging, in a
 * real repo used as the hub: open, aborted, tried again, aborted, then made. */
const FM = mktmp();
const fmGit = (args) => execSync(`git -c user.name=t -c user.email=t@t -c commit.gpgsign=false ${args}`, { cwd: FM, stdio: 'pipe' });
const fmQ = path.join(FM, 'queues', 'w.n1.queue.md');
const fmBlk = (id) => `\n## 2026-10-01 18:0${id} · from orch · id ${id}\nmessage ${id}\n`;
fs.mkdirSync(path.join(FM, 'queues'), { recursive: true });
fs.writeFileSync(path.join(FM, '.gitignore'), '.qstate/\nqueues/read/\n*.acks\n');
fs.writeFileSync(fmQ, fmBlk(1) + fmBlk(2) + fmBlk(3));
fs.writeFileSync(path.join(FM, 'notes.md'), 'base\n');
fmGit('init -q -b main'); fmGit('add -A'); fmGit('commit -q -m base');
fmGit('checkout -q -b other');
fs.appendFileSync(fmQ, fmBlk(4)); fs.writeFileSync(path.join(FM, 'notes.md'), 'other\n'); fmGit('commit -q -am other');
fmGit('checkout -q main');
fs.writeFileSync(path.join(FM, 'notes.md'), 'local\n'); fmGit('commit -q -am local');
const fmSeen = [];
const fmWait = async () => {
  const r = await queueLib.queueWait('w', { timeout: 0, root: FM });
  const ids = r.changed ? [...r.text.matchAll(/· id (\d+)/g)].map(m => Number(m[1])) : [];
  fmSeen.push(...ids);
  return ids.join();
};
const fmOff = () => parseInt(fs.readFileSync(path.join(FM, '.qstate', 'w.n1.queue.md.offset'), 'utf8'), 10);
const fmMerge = () => { try { fmGit('merge --no-edit -q other'); return 'made'; } catch { return 'conflict'; } };
ok(await fmWait() === '1,2,3', 'failed merge: before it, the queue is read to its end');
ok(fmMerge() === 'conflict' && /message 4/.test(fs.readFileSync(fmQ, 'utf8')),
  'failed merge: the merge stops on a conflict elsewhere, with the longer queue file in the hub');
ok(await fmWait() === '4', 'failed merge: a reader takes the new block while it stands open, and only that block');
const fmLong = fs.statSync(fmQ).size;
fmGit('merge --abort');
const fmAbort = await fmWait();
ok(fmAbort === '', `failed merge: after the abort put the shorter file back, nothing is handed out again (got ${fmAbort})`);
ok(fmOff() === fmLong, `failed merge: and the cursor stays where it was, not at 0: the shorter file holds nothing newer (got ${fmOff()} of ${fmLong})`);
ok(fmMerge() === 'conflict' && await fmWait() === '',
  'failed merge: the next failed try hands out nothing — its one new block was had the first time');
fmGit('merge --abort');
ok(await fmWait() === '' && fmOff() === fmLong, 'failed merge: nor does its abort');
fmMerge(); fs.writeFileSync(path.join(FM, 'notes.md'), 'merged\n'); fmGit('commit -q -am merged');
ok(await fmWait() === '', 'failed merge: the merge that is made hands out nothing new');
fs.appendFileSync(fmQ, fmBlk(5));
ok(await fmWait() === '5', 'failed merge: and the block after it is delivered, alone');
ok(fmSeen.join() === '1,2,3,4,5', `failed merge: every block was delivered exactly once (got ${fmSeen})`);
// What the watermark's id does NOT cover: a file that holds nothing it has seen is delivered whole.
const fmAt = async (file, cursor) => {
  fs.writeFileSync(fmQ, file);
  fs.writeFileSync(path.join(FM, '.qstate', 'w.n1.queue.md.offset'), cursor);
  return fmWait();
};
const fmMark = '## 2026-10-01 18:04 · from orch · id 4';
const fmLater = (id) => `\n## 2026-10-02 09:0${id} · from orch · id ${id}\nmessage ${id}\n`;
ok(await fmAt(fmLater(1) + fmLater(2), `999999\n${fmMark}\n`) === '1,2',
  'shrunk: a file recreated with its ids from 1 again, written after the watermark, is delivered whole');
ok(await fmAt(fmBlk(5) + fmBlk(6), `999999\n${fmMark}\n`) === '5,6',
  'shrunk: a purge that took the watermark with it leaves only newer ids, and they are delivered');
const fm123 = fmBlk(1) + fmBlk(2) + fmBlk(3);
ok(await fmAt(fm123 + fmBlk(4) + fmBlk(5), `${Buffer.byteLength(fm123)}\n${fmMark}\n`) === '5',
  'ahead: with the watermark past the cursor, the blocks up to it are skipped and the one after it delivered');
const fmLegacy = (n) => `\n## 2026-10-01 18:0${n} · from orch\nlegacy ${n}\n`;
fs.writeFileSync(fmQ, fmLegacy(1) + fmLegacy(2));
fs.writeFileSync(path.join(FM, '.qstate', 'w.n1.queue.md.offset'), `0\n## 2026-10-01 18:01 · from orch\n`);
const fmNoId = await queueLib.queueWait('w', { timeout: 0, root: FM });
ok(fmNoId.changed && /legacy 1/.test(fmNoId.text) && /legacy 2/.test(fmNoId.text),
  'ahead: a watermark without an id is not trusted to skip anything');

/* ── a file caught while it is written ──
 * A shard stood cut at 9216 bytes, in the middle of a character inside the last block its reader
 * had been handed, and was whole again a minute later. The cursor went to the cut, and once the
 * file was whole the rest of that block went out a second time, without its header: the same 411
 * bytes, twice in one afternoon. */
{
  const CW = mktmp();
  fs.mkdirSync(path.join(CW, 'queues'), { recursive: true });
  const cwQ = path.join(CW, 'queues', 'w.n2.queue.md');
  const cwOff = () => parseInt(fs.readFileSync(path.join(CW, '.qstate', 'w.n2.queue.md.offset'), 'utf8'), 10);
  const cwBlk = (n, body) => `\n## 2026-10-05 22:0${n} · from fir · id fir-${n}\n${body}\n`;
  const handed = [];
  const cwWait = async () => {
    const r = await queueLib.queueWait('w', { timeout: 0, root: CW });
    if (r.changed) handed.push(r.text);
    return r.changed ? r.text : '';
  };
  const b1 = cwBlk(1, 'order one');
  const b2 = cwBlk(2, 'probe written — 230112 bytes, the size of the file\nthe second fetch gave the same sha — the transfer holds');
  const whole = Buffer.from(b1 + b2);
  fs.writeFileSync(cwQ, whole);
  ok(/order one/.test(await cwWait()), 'cut: before it, the queue is read to its end');
  const end = cwOff();
  const mid = whole.lastIndexOf(Buffer.from('—')) + 1;   // inside a three-byte character of the last block
  for (const i of [1, 2]) {
    fs.writeFileSync(cwQ, whole.subarray(0, mid));
    const cut = await cwWait();
    ok(cut === '' && cwOff() === end, `cut ${i}: a file cut inside the last block handed out hands out nothing, and the cursor stays (got ${cwOff()} of ${end})`);
    fs.writeFileSync(cwQ, whole);
    const back = await cwWait();
    ok(back === '', `cut ${i}: once the file is whole again, nothing of that block goes out a second time (got ${JSON.stringify(back.slice(0, 60))})`);
  }
  for (const [what, n] of [['inside the block before it', Buffer.byteLength(b1) - 3], ['to nothing', 0]]) {
    fs.writeFileSync(cwQ, whole.subarray(0, n));
    const cut = await cwWait();
    fs.writeFileSync(cwQ, whole);
    const back = await cwWait();
    ok(cut === '' && back === '' && cwOff() === end, `cut ${what}: nothing goes out, and the cursor is where it was`);
  }
  fs.writeFileSync(cwQ, whole.subarray(0, mid));
  await cwWait();
  const b3 = cwBlk(3, 'order three');
  fs.writeFileSync(cwQ, Buffer.concat([whole, Buffer.from(b3)]));
  const next = await cwWait();
  ok(next === b3.trim(), `cut: the block written after it goes out whole, header and all, and alone (got ${JSON.stringify(next.slice(0, 60))})`);
  // A purge, then a message longer than what it removed before the next poll: the old offset is
  // now inside that message, and it goes out from its header.
  const b4 = cwBlk(4, 'order four, longer than the first one was\n## Notes\nthis heading is part of the message');
  fs.writeFileSync(cwQ, b2 + b3 + b4);
  const purged = await cwWait();
  ok(purged === b4.trim(), `purge: a message written past the old offset goes out whole, not from its middle (got ${JSON.stringify(purged.slice(0, 60))})`);
  // The file shorter, with a block after the watermark: what goes out starts where the watermark's
  // block ends, and a heading inside that block is not where it ends.
  const b5 = cwBlk(5, 'order five');
  fs.writeFileSync(cwQ, b3 + b4 + b5);
  const after = await cwWait();
  ok(after === b5.trim(), `purge: a heading inside the last message handed out does not end it (got ${JSON.stringify(after.slice(0, 60))})`);
  const ids = handed.flatMap(t => [...t.matchAll(/· id fir-(\d+)/g)].map(m => m[1]));
  ok(ids.join() === '1,2,3,4,5' && handed.every(t => t.startsWith('## ')),
    `cut: every block went out once, and every handout starts with its header (got ${ids})`);
}

/* ── a block caught while it is written ──
 * The same relay, the other way round: the file rewritten in place is LONGER than the cursor, and
 * its newest block is not all there yet. Handed out, the first part went out alone, and the rest
 * followed on the next poll without its header. */
{
  const GW = mktmp();
  fs.mkdirSync(path.join(GW, 'queues'), { recursive: true });
  const gwQ = path.join(GW, 'queues', 'w.n2.queue.md');
  const gwOff = () => parseInt(fs.readFileSync(path.join(GW, '.qstate', 'w.n2.queue.md.offset'), 'utf8'), 10);
  const gwBlk = (n, body) => `\n## 2026-10-07 12:1${n} · from fir · id fir-${n}\n${body}\n`;
  const gwWait = async () => { const r = await queueLib.queueWait('w', { timeout: 0, root: GW }); return r.changed ? r.text : ''; };
  const b1 = gwBlk(1, 'order one'), b2 = gwBlk(2, 'order two — the long one\nwith a second line'), b3 = gwBlk(3, 'order three');
  fs.writeFileSync(gwQ, b1);
  ok(/order one/.test(await gwWait()), 'growing: before it, the queue is read to its end');
  const all = Buffer.from(b1 + b2 + b3);
  fs.writeFileSync(gwQ, all.subarray(0, all.length - 4));
  const part = await gwWait();
  ok(part === b2.trim(), `growing: the whole block before a cut one goes out, the cut one does not (got ${JSON.stringify(part.slice(0, 60))})`);
  fs.writeFileSync(gwQ, all);
  const rest = await gwWait();
  ok(rest === b3.trim(), `growing: once whole, the cut block goes out whole, header and all (got ${JSON.stringify(rest.slice(0, 60))})`);
  const end = gwOff(), b4 = gwBlk(4, 'order four'), with4 = Buffer.concat([all, Buffer.from(b4)]);
  for (const n of [10, Buffer.byteLength(b4) - 3]) {
    fs.writeFileSync(gwQ, with4.subarray(0, all.length + n));
    const got = await gwWait();
    ok(got === '' && gwOff() === end, `growing: a block cut at byte ${n} of ${Buffer.byteLength(b4)} goes out not at all, and the cursor stays (got ${JSON.stringify(got)})`);
  }
  // Nothing has written to it for a minute: taken as it stands. A block added by hand without its
  // newline is late, not lost.
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(gwQ, old, old);
  const settled = await gwWait();
  ok(settled === b4.slice(0, -3).trim(), `growing: a file left as it is for a minute goes out as it stands (got ${JSON.stringify(settled)})`);
}

/* ── a cursor inside the last block handed out ──
 * A cut that falls just after a newline inside the newest block looks whole, and that part goes
 * out. Its rest must not follow as a message of its own, without its header: the same block in two
 * pieces is the double delivery a reader saw. Nor the rest of a block whose cursor an older hubd
 * left at a cut. The position is the block, not the byte. */
{
  const IB = mktmp();
  fs.mkdirSync(path.join(IB, 'queues'), { recursive: true });
  const ibQ = path.join(IB, 'queues', 'w.n3.queue.md');
  const ibBlk = (n, body) => `\n## 2026-10-08 09:0${n} · from fir · id fir-${n}\n${body}\n`;
  const handed = [];
  const ibWait = async () => {
    const r = await queueLib.queueWait('w', { timeout: 0, root: IB });
    if (r.changed) handed.push(r.text);
    return r.changed ? r.text : '';
  };
  const b1 = ibBlk(1, 'order one'), b2 = ibBlk(2, 'step one: stop the relay\nstep two: copy the shard\nstep three: start it');
  fs.writeFileSync(ibQ, b1);
  ok(await ibWait() === b1.trim(), 'inside: before it, the queue is read to its end');
  const all = Buffer.from(b1 + b2);
  fs.writeFileSync(ibQ, all.subarray(0, Buffer.byteLength(b1 + b2.slice(0, b2.indexOf('step two')))));
  const part = await ibWait();
  ok(part.startsWith('## 2026-10-08 09:02') && !/step two/.test(part),
    `inside: a cut just after a newline looks whole, and that part goes out (got ${JSON.stringify(part)})`);
  fs.writeFileSync(ibQ, all);
  const rest = await ibWait();
  ok(rest === '', `inside: once the block is whole, its rest does not go out as a message of its own (got ${JSON.stringify(rest)})`);
  const b3 = ibBlk(3, 'order three');
  fs.appendFileSync(ibQ, b3);
  ok(await ibWait() === b3.trim(), 'inside: the next block goes out whole, header and all, and alone');
  // A cursor an older hubd left inside a block, at a cut, and the file whole again.
  const b4 = ibBlk(4, 'order four\nwith a second line'), b5 = ibBlk(5, 'order five');
  fs.appendFileSync(ibQ, b4 + b5);
  fs.writeFileSync(path.join(IB, '.qstate', 'w.n3.queue.md.offset'),
    `${Buffer.byteLength(b1 + b2 + b3 + b4.slice(0, b4.indexOf('with')))}\n## 2026-10-08 09:04 · from fir · id fir-4\n`);
  const after = await ibWait();
  ok(after === b5.trim(), `inside: a cursor left inside a block resumes at the next header (got ${JSON.stringify(after.slice(0, 40))})`);
  // The rest of a block, then a header still being written: the header is no line yet, so the
  // cursor stops before it, and the block it starts goes out whole once it is there.
  const done5 = Buffer.from(b1 + b2 + b3 + b4 + b5);
  const b6 = ibBlk(6, 'order six\nits second line'), b7 = ibBlk(7, 'order seven');
  fs.writeFileSync(ibQ, Buffer.concat([done5, Buffer.from(b6.slice(0, b6.indexOf('its')))]));
  ok(/order six/.test(await ibWait()), 'inside: a cut just after the first line of a block hands that line out');
  const with7 = Buffer.concat([done5, Buffer.from(b6 + b7)]);
  fs.writeFileSync(ibQ, with7.subarray(0, done5.length + Buffer.byteLength(b6) + 10));
  const half = await ibWait();
  ok(half === '', `inside: the rest of that block and half a header after it hand out nothing (got ${JSON.stringify(half)})`);
  fs.writeFileSync(ibQ, with7);
  const seven = await ibWait();
  ok(seven === b7.trim(), `inside: once whole, the next block goes out whole, header and all (got ${JSON.stringify(seven.slice(0, 40))})`);
  ok(handed.every(t => t.startsWith('## ')), `inside: every handout starts with its header (got ${JSON.stringify(handed.map(t => t.slice(0, 12)))})`);
}

// this node's own shard (the tests run as node "cedar"), and an empty one of its own
fs.writeFileSync(path.join(QG, 'queues', 'ghost.cedar.queue.md'), oldMsg);
fs.writeFileSync(path.join(QG, 'queues', 'hollow.cedar.queue.md'), '');
const qgOld = new Date(Date.now() - 60 * 86400000);
fs.utimesSync(path.join(QG, 'queues', 'hollow.cedar.queue.md'), qgOld, qgOld);
const gcDry = queueLib.runQueueGc({ root: QG, days: 30 });
ok(gcDry.apply === false && fs.existsSync(path.join(QG, 'queues', 'ghost.cedar.queue.md')),
  'queue gc: the dry run moves nothing');
ok(gcDry.held.map(h => h.file).join() === 'hollow.cedar.queue.md' && /no message/.test(gcDry.held[0].why),
  `queue gc: an empty file is held back, with its reason; with no git mesh every other ghost is this node's to move (${gcDry.held.map(h => h.file)})`);
// who may move what, in a mesh: own shards and writerless ones, never a live node's, never an empty file
const liveSet = new Set(['cedar', 'n1']);
ok(/still writes to the mesh/.test(core.shardHold('n1', 2, liveSet)) && core.shardHold('Cedar', 2, liveSet) === null &&
  core.shardHold('gone', 2, liveSet) === null && core.shardHold(null, 2, liveSet) === null && /no message/.test(core.shardHold('cedar', 0, liveSet)) &&
  core.shardHold('n1', 2, null) === null,
  'shardHold: a live node\'s shard is held; this node\'s (any case), a gone node\'s, a node-less one move; an empty one never');
/* A node is live by its own files, whatever name its commits carry: mesh-sync commits under the
 * hostname unless HUBD_NODE is set where it runs. Node pine syncs as "pine-box", has no presence
 * snapshot, and wrote its journal today; node gone wrote its last line two months ago. */
{
  const prevHub = core.HUB, LM = mktmp();
  execSync('git init -q', { cwd: LM });
  core.setHubBase(LM); core.ensureHubDirs(); fs.mkdirSync(path.join(LM, 'queues'));
  const line = (ts) => JSON.stringify({ ts, project: 'p', agent: 'a', kind: 'note', text: 'x' }) + '\n';
  fs.writeFileSync(path.join(LM, 'journal.pine.jsonl'), line('2026-01-01 10:00') + line(core.now()));
  fs.writeFileSync(path.join(LM, 'journal.gone.jsonl'), line('2026-01-01 10:00'));
  fs.writeFileSync(path.join(LM, 'queues', 'ghost.pine.queue.md'), '## 2026-01-01 10:00 · from x\n\nold\n');
  fs.writeFileSync(path.join(LM, 'queues', 'recent.fir.queue.md'), `## ${core.now()} · from x\n\nnew\n`);
  execSync('git add -A && git -c user.name=pine-box -c user.email=m@m commit -q -m seed', { cwd: LM });
  const lm = core.liveMeshNodes({ root: LM, days: 30 });
  ok(lm.has('pine') && lm.has('fir') && !lm.has('gone'),
    `liveMeshNodes: a node whose journal or a queue shard of its name has a recent stamp is live, one whose newest line is old is not (${[...lm].sort()})`);
  ok(/still writes to the mesh/.test(core.shardHold('pine', 1, lm)), 'liveMeshNodes: so the idle shard of a live node under another commit name is held');
  core.setHubBase(prevHub);
}
const gcRun = queueLib.runQueueGc({ root: QG, days: 30, apply: true });
ok(gcRun.moved.sort().join() === 'ghost.cedar.queue.md,ghost.n1.queue.md,tapped.n1.queue.md' && !fs.existsSync(path.join(QG, 'queues', 'ghost.cedar.queue.md')) &&
  fs.existsSync(path.join(QG, 'queues', 'hollow.cedar.queue.md')),
  `queue gc: apply archives the ghosts that hold a message and leaves the empty one (moved ${gcRun.moved})`);
ok(fs.readFileSync(path.join(QG, 'queues', 'archive', 'ghost.cedar.queue.md'), 'utf8') === oldMsg,
  'queue gc: archived content is byte-identical — moved, never deleted');
ok(fs.existsSync(path.join(QG, 'queues', 'live.n1.queue.md')) && fs.existsSync(path.join(QG, 'queues', 'boss.n1.queue.md')),
  'queue gc: live and owner queues stay put');
ok(queueLib.queueSummaryForBrief({ root: QG }).find(r => r.role === 'live').neverRead === false,
  'brief: a consumed role is not flagged never-read');

// ── a queue message can say which task it is about ──
const QT = mktmp();
fs.mkdirSync(path.join(QT, 'queues'), { recursive: true });
core.setHubBase(QT); core.ensureHubDirs();
queueLib.queueSend('worker', 'HOLD: waiting on the owner', { from: 'dev-t', root: QT, task: 'pine-3', node: 'n1' });
queueLib.queueSend('worker', 'unrelated', { from: 'dev-t', root: QT, node: 'n1' });
const qtText = fs.readFileSync(path.join(QT, 'queues', 'worker.n1.queue.md'), 'utf8');
ok(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from dev-t · id n1-1 · task #pine-3$/m.test(qtText),
  'queue task ref: stamped after the sender, so the header pattern every reader uses still matches');
ok(queueLib.peekQueueDepth('worker', { root: QT }).pending === 2,
  'queue task ref: the existing depth reader is unaffected by the extra field');
ok(queueLib.parseTaskRefs(qtText).join(',') === 'pine-3', 'queue task ref: parsed back out of delivered text');
const qtWait = await queueLib.queueWait('worker', { timeout: 0, root: QT });
ok(qtWait.changed && qtWait.tasks && qtWait.tasks[0] === 'pine-3',
  'queue task ref: the consumer is told which task the message is about');

/* ── a cursor that cannot be written must be LOUD, never "nothing new" ──
 * Field measurement 2026-09-14: four live roles, 12-43 KB of orders each,
 * undelivered for a day. Every wait answered NO_CHANGES, every send answered delivered, every role
 * logged "queue empty". Cause: a root-run command left a root-owned cursor and the role — another
 * user — could not advance it, which drainFile caught exactly like a busy lock. */
if (process.getuid && process.getuid() !== 0) {
  const QS = mktmp();
  fs.mkdirSync(path.join(QS, 'queues'), { recursive: true });
  fs.mkdirSync(path.join(QS, '.qstate'), { recursive: true });
  core.setHubBase(QS); core.ensureHubDirs();
  queueLib.queueSend('stuck', 'order one', { from: 'orch', root: QS, node: 'n1' });
  ok((await queueLib.queueWait('stuck', { timeout: 0, root: QS })).changed, 'stall: setup — the first order is delivered normally');
  queueLib.queueSend('stuck', 'order two, sent while the cursor is read-only', { from: 'orch', root: QS, node: 'n1' });
  const offFile = path.join(QS, '.qstate', 'stuck.n1.queue.md.offset');
  fs.chmodSync(offFile, 0o444);
  let stallErr = null;
  try { await queueLib.queueWait('stuck', { timeout: 0, root: QS }); } catch (e) { stallErr = e; }
  ok(stallErr && stallErr.name === 'QueueStalled',
    `stall: a wait on an unwritable cursor throws instead of reporting NO_CHANGES (got ${stallErr ? stallErr.name : 'no error'})`);
  ok(stallErr && /silently held forever/.test(stallErr.message) && /chmod/.test(stallErr.message),
    'stall: the error says what it costs and how to fix it');
  ok(queueLib.queueInventory({ root: QS }).find(x => x.file === 'stuck.n1.queue.md').stalled === 'EACCES',
    'stall: the inventory doctor reads carries it too, so it is visible without waiting');
  // A second role in the same hub stays deliverable: one broken cursor must not hide the rest.
  queueLib.queueSend('fine', 'unrelated order', { from: 'orch', root: QS, node: 'n1' });
  const okRole = await queueLib.queueWait('fine', { timeout: 0, root: QS });
  ok(okRole.changed && /unrelated order/.test(okRole.text), 'stall: another role in the same hub still delivers');
  fs.chmodSync(offFile, 0o644);
  const recovered = await queueLib.queueWait('stuck', { timeout: 0, root: QS });
  ok(recovered.changed && /order two/.test(recovered.text), 'stall: once writable, the held order is delivered — nothing was lost');
  // A marker left by a process that is gone is litter, and it used to stay forever.
  const waiter = path.join(QS, '.qstate', 'stuck.waiter');
  fs.writeFileSync(waiter, JSON.stringify({ pid: 999999, since: new Date().toISOString() }));
  await queueLib.queueWait('stuck', { timeout: 0, root: QS });
  ok(!fs.existsSync(waiter), 'stall: a waiter marker whose process is dead is cleared, not reported as a competitor');
  fs.rmSync(QS, { recursive: true, force: true });
}

// ── delivered vs pending, across hosts, in one answer ──
const QL = mktmp();
fs.mkdirSync(path.join(QL, 'queues'), { recursive: true });
fs.mkdirSync(path.join(QL, '.qstate'), { recursive: true });
core.setHubBase(QL); core.ensureHubDirs();
queueLib.queueSend('w', 'one', { from: 'dev-t', root: QL, node: 'hostA' });
// multi-byte on purpose (— is 3 bytes, · is 2): a cursor counts BYTES, so slicing the file as
// a JS string instead of a Buffer would miscount delivered/pending on any non-ASCII message.
queueLib.queueSend('w', 'two — a multi-byte dash · and a bullet', { from: 'dev-t', root: QL, node: 'hostA' });
queueLib.queueSend('w', 'three', { from: 'dev-t', root: QL, node: 'hostB' });
const drained = await queueLib.queueWait('w', { timeout: 0, root: QL });   // consumes hostA + hostB
ok(drained.changed, 'ledger: setup consumed the queue');
queueLib.queueSend('w', 'four, arrived after the read', { from: 'dev-t', root: QL, node: 'hostA' });
const led = queueLib.queueLedger({ root: QL }).roles.find(x => x.role === 'w');
ok(led.total === 4 && led.delivered === 3 && led.pending === 1,
  `ledger: totals are aggregated across hosts (${JSON.stringify({ t: led.total, d: led.delivered, p: led.pending })})`);
ok(led.files.length >= 2 && led.files.every(f => f.total === f.delivered + f.pending),
  'ledger: every per-host file reconciles on its own too');

// ── never create a SECOND spelling of a queue file that already exists ───────
/* Two spellings of one host ("Pine" from a raw hostname, "pine" through JOURNAL_NODE) became
 * two tracked paths, and on a case-insensitive filesystem two paths differing only by case are one
 * file for two index entries. git can satisfy one; `git add -A` stages nothing for the other; every
 * merge that must write it refuses. One node sat 228 commits outside its own mesh while its sync
 * retried every 60 seconds. Readers were always fine — that was the part checked at the time. */
const QCOL = mktmp();
fs.mkdirSync(path.join(QCOL, 'queues'), { recursive: true });
const qcolDir = path.join(QCOL, 'queues');
fs.writeFileSync(path.join(qcolDir, 'hv.Pine.queue.md'), '\n## 2026-09-01 10:00 · from orchestrator\nlegacy\n');
/* The assertion is on the INVARIANT, not on the spelling that comes back. Where the filesystem is
 * case-insensitive the OS already collapses the two names, so `exact` matches and the requested
 * spelling is returned — and it is the same file. Where it is case-sensitive the scan finds the
 * existing name. Both answers satisfy "one file per role and node"; only that is worth asserting,
 * and only case-sensitive nodes can create the pair in the first place. */
/* The decision itself, as a pure function over a list of names — the only way this branch can be
 * tested here at all. On a case-insensitive filesystem the OS collapses the two names, so every
 * filesystem-level assertion below passes with the guard removed entirely; the nodes that actually
 * take this branch are the case-sensitive ones, and they are not the ones running these tests. */
ok(queueLib.pickExistingVariant(['hv.Pine.queue.md', 'other.x.queue.md'], 'hv.pine.queue.md') === 'hv.Pine.queue.md',
  'pickExistingVariant: finds the spelling already on disk');
ok(queueLib.pickExistingVariant(['hv.pine.queue.md'], 'hv.pine.queue.md') === null,
  'pickExistingVariant: the exact name is not a variant of itself');
ok(queueLib.pickExistingVariant(['hv.fir.queue.md', 'hvx.pine.queue.md'], 'hv.pine.queue.md') === null,
  'pickExistingVariant: a different node or role is never treated as a case-variant');
ok(queueLib.pickExistingVariant([], 'hv.pine.queue.md') === null,
  'pickExistingVariant: an empty queues dir yields the canonical name');

const qcolProbe = path.join(qcolDir, 'CaseProbe'); fs.writeFileSync(qcolProbe, '');
const qcolInsensitive = fs.existsSync(path.join(qcolDir, 'caseprobe'));
fs.rmSync(qcolProbe);
ok(path.basename(queueLib.resolveQueueFile(qcolDir, 'hv', 'pine')) ===
   (qcolInsensitive ? 'hv.pine.queue.md' : 'hv.Pine.queue.md'),
  'resolveQueueFile: resolves to the file that already exists, whatever this filesystem calls it');
ok(path.basename(queueLib.resolveQueueFile(qcolDir, 'hv', 'fir')) === 'hv.fir.queue.md',
  'resolveQueueFile: a genuinely different node still gets its own file');
ok(path.basename(queueLib.resolveQueueFile(qcolDir, 'other', 'pine')) === 'other.pine.queue.md',
  'resolveQueueFile: a different role is not confused with one that exists');
queueLib.queueSend('hv', 'sent after the rename', { from: 'dev-t', root: QCOL, node: 'pine' });
const qcFiles = fs.readdirSync(qcolDir).filter(f => /^hv\./i.test(f)).sort();
ok(qcFiles.length === 1 && qcFiles[0] === 'hv.Pine.queue.md',
  `queueSend: appends to the existing file instead of creating a colliding pair (got ${qcFiles.join(', ')})`);
ok(fs.readFileSync(path.join(qcolDir, 'hv.Pine.queue.md'), 'utf8').includes('sent after the rename'),
  'queueSend: and the message really landed there');
/* The other creation site, and the easier one to miss because waiting looks read-only: queueWait
 * touches its own node's file so a fresh waiter has something to track. Named for THIS node's
 * identity with the case flipped, which is exactly the shape the incident had. */
const qcolOwn = core.JOURNAL_NODE;
const qcolFlipped = qcolOwn.charAt(0).toUpperCase() + qcolOwn.slice(1);
fs.writeFileSync(path.join(qcolDir, `hv3.${qcolFlipped}.queue.md`), '');
await queueLib.queueWait('hv3', { root: QCOL, timeout: 0, subscriber: 'x' });
const qcW = fs.readdirSync(qcolDir).filter(f => /^hv3\./i.test(f));
ok(qcW.length === 1,
  `queueWait: waiting does not create a second spelling either (got ${qcW.join(', ')})`);

// ── a role's queue as a view on its tasks ──
const WK = mktmp();
core.setHubBase(WK); core.ensureHubDirs();
{
  fs.mkdirSync(path.join(WK, 'queues'), { recursive: true });
  const a1 = core.runTaskAdd({ project: 'p', text: 'first job\nwith a brief', assignee: 'w1', importance: 'high', by: 'dev-t' }).task.id;
  const a2 = core.runTaskAdd({ project: 'p', text: 'second job', assignee: 'w1', by: 'dev-t' }).task.id;
  const a3 = core.runTaskAdd({ project: 'p', text: 'after the first', assignee: 'w1', depends_on: [a1], by: 'dev-t' }).task.id;
  core.runTaskAdd({ project: 'p', text: 'someone else\'s', assignee: 'w2', by: 'dev-t' });
  const w1 = await queueLib.queueWait('w1', { timeout: 0, root: WK, work: true });
  ok(w1.changed && w1.offered.join(',') === [a1, a2].join(',') && !w1.work.some(w => w.id === a3),
    'work: the view is the role\'s ready tasks, most urgent first — a task waiting on an open one is not offered');
  const w2 = await queueLib.queueWait('w1', { timeout: 0, root: WK, work: true });
  ok(w2.changed && w2.offered.includes(a1), 'work: reading the view consumes nothing — a turn that did nothing with a task gets it again');
  core.runClaim({ task: a1, agent: 'w1', ttlMin: 30 });
  core.runClaim({ task: a2, agent: 'w1', ttlMin: 30 });
  const w3 = await queueLib.queueWait('w1', { timeout: 0, root: WK, work: true });
  ok(!w3.changed, 'work: a started (claimed) task is in progress and does not wake the role again');
  const db = core.loadClaims(); for (const c of db.claims) if (c.area === core.taskClaimArea(a1)) c.since = '2020-01-01 00:00';
  fs.writeFileSync(path.join(WK, 'claims.json'), JSON.stringify(db));
  const w4 = await queueLib.queueWait('w1', { timeout: 0, root: WK, work: true });
  ok(w4.changed && w4.offered.join(',') === String(a1), 'work: when the claim lapses — a dead session, an abandoned turn — the task is offered again');
  queueLib.queueSend('w1', 'clarification: use the staging db', { from: 'head-x', root: WK, node: 'n1', task: String(a2) });
  queueLib.queueSend('w1', 'ORDER: do the second job now', { from: 'head-x', root: WK, node: 'n1', task: String(a2) });
  core.runTaskUpdate({ id: a2, status: 'done', why: 'test: closed on what the test checked', by: 'head-x' });   // the cancellation
  queueLib.queueSend('w1', 'general note, no task', { from: 'head-x', root: WK, node: 'n1' });
  const w5 = await queueLib.queueWait('w1', { timeout: 0, root: WK, work: true });
  ok(w5.changed && !/second job now/.test(w5.text) && /general note/.test(w5.text) && w5.skipped.length === 2 && w5.skipped[0].status[0] === 'done',
    'work: an order about a task that was closed meanwhile is held back — cancelling is closing, and nothing is left to execute');
  queueLib.queueSend('w1', 'note on the first: tests live in ci/', { from: 'head-x', root: WK, node: 'n1', task: String(a1) });
  const view = queueLib.roleWork('w1', { root: WK });
  ok(view.find(w => w.id === a1).messages.some(m => /tests live in ci/.test(m.text)) && view.find(w => w.id === a1).title === 'first job',
    'work: what was said about a task travels with it, and the task carries its short title');
  let ec = null; try { core.runClaim({ task: a2, agent: 'w1' }); } catch (e) { ec = e.message; }
  ok(/nothing to start/.test(ec || ''), 'work: a closed task cannot be started');
  core.runRelease({ task: a1, agent: 'w1' });
  ok(!core.activeClaims(core.loadClaims().claims).some(c => c.area === core.taskClaimArea(a1)), 'work: release --task gives a started task back');
  // without work mode nothing changes: the closed task's order is delivered like any message
  queueLib.queueSend('w9', 'plain order', { from: 'head-x', root: WK, node: 'n1', task: String(a2) });
  const w6 = await queueLib.queueWait('w9', { timeout: 0, root: WK });
  ok(w6.changed && /plain order/.test(w6.text) && !('work' in w6), 'work: a wait without work mode delivers exactly as before');
  const cli = run(`queue work w1 --json`, { HUBD_DIR: WK, HUBD_TEAM_DIR: WK, HUBD_NODE: 'n1' });
  ok(cli.code === 0 && JSON.parse(cli.out).offered.includes(a1), 'work: hub queue work reads the view without waiting');
}
core.setHubBase(T0); core.ensureHubDirs();

// ── two readers of one work queue, across nodes ──
const RD = mktmp();
core.setHubBase(RD); core.ensureHubDirs();
{
  core.runResourceSet({ slug: 'rw', type: 'role', attrs: { rank: 'worker', project: 'p' }, by: 'dev-t' });
  core.runHeartbeat({ agent: 'rw', role: 'rw' });
  const nobody = core.queueReaderConflicts();
  ok(!nobody.length, 'readers: one live session of a role is no conflict');
  fs.writeFileSync(path.join(RD, 'presence.n2.json'), JSON.stringify({ node: 'n2', written: core.now(), agents: [{ agent: 'rw', role: 'rw', last_seen: core.now(), ttlMin: 15, node: 'n2' }] }));
  const two = core.queueReaderConflicts();
  ok(two.length === 1 && two[0].how === 'nodes' && two[0].nodes.join() === 'cedar,n2', `readers: the same role alive on two nodes is two readers (${JSON.stringify(two)})`);
  ok(core.runLint().findings.some(f => f.id === 'two-readers-one-queue' && /alive on 2 nodes/.test(f.what)), 'lint: and a finding');
  const au = core.runAudit({ git: false });
  ok(au.findings.some(f => f.id === 'two-readers-one-queue' && f.key === 'two-readers-one-queue:rw:nodes'), 'audit: and an audit finding with a stable key');
  fs.writeFileSync(path.join(RD, 'subscriber-roles.json'), '["rw"]');
  ok(!core.queueReaderConflicts().length, 'readers: a broadcast role has many readers by design');
}
core.setHubBase(T0); core.ensureHubDirs();

// ── acks: an acked block leaves the unacked list, and id 1 is not id 12 ──
const AK = mktmp();
{
  for (let i = 1; i <= 12; i++) queueLib.queueSend('ak', 'order ' + i, { from: 'dev-t', root: AK, node: 'n1' });
  await queueLib.queueWait('ak', { root: AK, timeout: 0 });
  ok(queueLib.peekQueueDepthWithAcks('ak', { root: AK }).unacked === 12, 'acks: a delivered block is unacked until acked');
  const never = queueLib.queueSendChecked('ak', 'order 13', { from: 'dev-t', root: AK, newReader: true });
  ok(never.unacked === undefined && !never.ackNote, 'acks: read is handled for a sender (task 387): the send says nothing of acks');
  queueLib.queueAck('ak', 'n1-12', { root: AK });
  queueLib.queueAck('ak', '3', { root: AK });
  const u = queueLib.peekQueueDepthWithAcks('ak', { root: AK });
  ok(!queueLib.queueSendChecked('ak', 'order 14', { from: 'dev-t', root: AK, newReader: true }).ackNote, 'acks: once the role acks, the send says nothing of it');
  ok(u.unacked === 10 && !u.unackedBlocks.some(b => b.id === 'n1-12' || b.id === 'n1-3'),
    `acks: an acked block leaves the unacked count, and a bare number is the one id ending in it (it only ever grew; got ${u.unacked})`);
  // a trimmed shard that still holds id 12 but not id 1, read before the shard that holds id 1
  fs.writeFileSync(path.join(AK, 'queues', 'ak2.a.queue.md'), '## 2026-09-01 10:00 · from dev-t · id 12\nlate\n');
  fs.writeFileSync(path.join(AK, 'queues', 'ak2.b.queue.md'), '## 2026-09-01 10:00 · from dev-t · id 1\nfirst\n');
  queueLib.queueAck('ak2', 1, { root: AK });
  ok(!fs.existsSync(path.join(AK, 'queues', 'ak2.a.acks')) && fs.existsSync(path.join(AK, 'queues', 'ak2.b.acks')),
    'acks: id 1 is acked in the shard that holds id 1, not in one that holds id 12');
  // two nodes' files each hold a bare id 1 (before 0.9.54 ids ran per file); one is acked
  fs.writeFileSync(path.join(AK, 'queues', 'ak3.a.queue.md'), '## 2026-09-01 10:00 · from dev-t · id 1\nfrom a\n');
  fs.writeFileSync(path.join(AK, 'queues', 'ak3.a.acks'), '{"id":1,"status":"delivered","ts":"2026-09-01 10:01"}\n{"id":1,"status":"acked","ts":"2026-09-01 10:02"}\n');
  fs.writeFileSync(path.join(AK, 'queues', 'ak3.b.queue.md'), '## 2026-09-02 10:00 · from dev-t · id 1\nfrom b\n');
  fs.writeFileSync(path.join(AK, 'queues', 'ak3.b.acks'), '{"id":1,"status":"delivered","ts":"2026-09-02 10:01"}\n');
  ok(queueLib.getUnacked('ak3', { root: AK }).total === 1, 'acks: a bare id 1 acked in one file and delivered in another is one unacked block');
  queueLib.queueAck('ak3', 1, { root: AK });
  ok(queueLib.getUnacked('ak3', { root: AK }).total === 0,
    'acks: acking it acks the file where it still waits, not the one where it is already acked');
  let bad = null; try { queueLib.queueAck('ak', 'x1', { root: AK }); } catch (e) { bad = e.message; }
  ok(/"· id" of the block's header/.test(bad || ''), 'acks: a block id that is no id is refused, not searched for');
}

// ── read marks: every node counts what the role's reader read ──
/* Measured on a live mesh: one role, 71 messages; the node that wrote them said 44 pending, the node
 * that read them said 0. A cursor never leaves its node; a read mark does. Two roots stand in for
 * two nodes, the reader runs as a process with the other node's name, and copying queues/ across is
 * what the mesh does. Each test below fails if the mark, or the merge on read, is taken out. */
{
  const A = mktmp(), B = mktmp();
  const sync = (from, to) => fs.cpSync(path.join(from, 'queues'), path.join(to, 'queues'), { recursive: true });
  fs.mkdirSync(path.join(A, 'hub'), { recursive: true });   // a command that only reads wants its hub there
  const asNode = (root, node) => ({ env: { HUBD_DIR: path.join(root, 'hub'), HUBD_TEAM_DIR: root, HUBD_QUEUE_DIR: root, HUBD_NODE: node }, cwd: root });
  const F = 'rm.cedar.queue.md';
  for (let i = 1; i <= 5; i++) queueLib.queueSend('rm', 'order ' + i, { from: 'dev-t', root: A, node: 'cedar' });
  sync(A, B);
  const w = cli(['queue', 'wait', 'rm', '--timeout', '0'], asNode(B, 'fir'));
  ok(w.code === 0 && /order 5/.test(w.out), 'read marks: setup — the reader on the other node took all five');
  ok(fs.existsSync(path.join(B, 'queues', 'read', 'rm.fir.json')), 'read marks: the reader publishes its position under its own node name');
  sync(B, A);
  const la = queueLib.queueLedger({ root: A, role: 'rm' }).roles[0], lb = queueLib.queueLedger({ root: B, role: 'rm' }).roles[0];
  ok(la.delivered === 5 && la.pending === 0,
    `read marks: the writing node no longer counts as pending what was read on another (got ${la.delivered} delivered, ${la.pending} pending)`);
  ok(la.delivered === lb.delivered && la.pending === lb.pending, 'read marks: and both nodes count the same');
  const fa = la.files.find(f => f.file === F);
  ok(fa.readBy === 'fir' && fa.cursor === null, 'read marks: the ledger says which node read it, and that this one holds no cursor');
  ok(queueLib.peekQueueDepth('rm', { root: A }).pending === 0, 'read marks: the depth a sender is shown agrees');
  ok(/read to \d+\/\d+B on fir at /.test(cli(['queue', 'status', 'rm'], asNode(A, 'cedar')).out), 'read marks: queue status names the reading node');
  ok(queueLib.queueInventory({ root: A }).find(x => x.file === F).read, 'read marks: a file read on another node is not a ghost or stranded here');

  // a cursor left here by an earlier reader does not drag the count back: the furthest one wins
  const text = fs.readFileSync(path.join(A, 'queues', F), 'utf8');
  const afterTwo = Buffer.byteLength(text.slice(0, text.indexOf('\n## ', text.indexOf('order 2')) + 1));
  fs.mkdirSync(path.join(A, '.qstate'), { recursive: true });
  fs.writeFileSync(path.join(A, '.qstate', F + '.offset'), String(afterTwo));
  const stale = queueLib.queueLedger({ root: A, role: 'rm' }).roles[0];
  ok(stale.delivered === 5 && stale.files.find(f => f.file === F).cursor === afterTwo,
    `read marks: a stale cursor here is kept for forensics and outranked (got ${stale.delivered} delivered)`);

  // the header is what is trusted, not the offset: trimmed above the mark still reads to the end,
  // recreated with other content does not look read at all
  const C = mktmp(), D = mktmp();
  sync(A, C); sync(A, D);
  fs.writeFileSync(path.join(C, 'queues', F), text.slice(text.indexOf('\n## ', text.indexOf('order 3'))));
  const tc = queueLib.queueLedger({ root: C, role: 'rm' }).roles[0];
  ok(tc.total === 2 && tc.delivered === 2, `read marks: a file trimmed above the mark is still read to its end (got ${tc.delivered}/${tc.total})`);
  fs.writeFileSync(path.join(D, 'queues', F), '\n## 2020-01-01 00:00 · from dev-t · id 1\nanother file now\n' + 'x'.repeat(text.length));
  const td = queueLib.queueLedger({ root: D, role: 'rm' }).roles[0];
  ok(td.delivered === 0 && td.pending === 1, 'read marks: a recreated file under the same name does not inherit the old mark');

  // handing the file out again — a cursor lost on the reader node — writes no second "delivered"
  fs.rmSync(path.join(B, '.qstate', F + '.offset'));
  const again = cli(['queue', 'wait', 'rm', '--timeout', '0'], asNode(B, 'fir'));
  const acks = fs.readFileSync(path.join(B, 'queues', 'rm.cedar.acks'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  ok(/order 1/.test(again.out) && acks.length === 5 && new Set(acks.map(a => a.id)).size === 5,
    `acks: a block handed out twice is delivered once in the log (got ${acks.length} lines)`);
  ok(queueLib.queueLedger({ root: B, role: 'rm' }).roles[0].delivered === 5, 'read marks: and the re-read leaves the position where it was');

  // a tap watches the fleet and reads for nobody: no mark, no ack
  const TP = mktmp();
  queueLib.queueSend('tp', 'watched, not taken', { from: 'dev-t', root: TP, node: 'cedar' });
  const tap = await queueLib.queueWaitAll({ root: TP, timeout: 0 });
  ok(tap.changed && !fs.existsSync(path.join(TP, 'queues', 'read')) && !fs.existsSync(path.join(TP, 'queues', 'tp.cedar.acks')),
    'read marks: a tap leaves no read mark and no ack');
  ok(queueLib.peekQueueDepth('tp', { root: TP }).pending === 1, 'read marks: so what a tap saw is still pending for the role');

  // a broadcast reader is counted per subscriber, from any node
  const S = mktmp(), S2 = mktmp();
  fs.writeFileSync(path.join(S, 'subscriber-roles.json'), '["bc"]');
  fs.writeFileSync(path.join(S2, 'subscriber-roles.json'), '["bc"]');
  queueLib.queueSend('bc', 'to everyone', { from: 'dev-t', root: S, node: 'cedar' });
  await queueLib.queueWait('bc', { root: S, subscriber: 'p1', timeout: 0 });
  sync(S, S2);
  const rd = queueLib.queueLedger({ root: S2, role: 'bc' }).roles[0].readers.find(x => x.subscriber === 'p1');
  ok(rd && rd.behind === 0 && rd.on.join() === 'cedar', `read marks: a subscriber read on another node shows as a reader there (${JSON.stringify(rd)})`);
}

// ── block ids continue past the ack log, and an archived file takes its log with it ──
{
  const I = mktmp();
  for (let i = 1; i <= 3; i++) queueLib.queueSend('ic', 'order ' + i, { from: 'dev-t', root: I, node: 'n1' });
  await queueLib.queueWait('ic', { root: I, timeout: 0 });
  fs.writeFileSync(path.join(I, 'queues', 'ic.n1.queue.md'), '');   // emptied by hand, as a purge does
  fs.rmSync(path.join(I, '.qstate', 'ids.n1'));                      // and the node's counter gone with its .qstate
  queueLib.queueSend('ic', 'after the purge', { from: 'dev-t', root: I, node: 'n1' });
  ok(/· id n1-4\n/.test(fs.readFileSync(path.join(I, 'queues', 'ic.n1.queue.md'), 'utf8')),
    'ids: a file emptied by hand, its node\'s counter lost, continues at 4 — a second n1-1 would be answered by the old log');
  queueLib.archiveQueueFile(I, 'ic.n1.queue.md');
  ok(fs.existsSync(path.join(I, 'queues', 'archive', 'ic.n1.acks')) && !fs.existsSync(path.join(I, 'queues', 'ic.n1.acks')),
    'archive: the ack log moves with its queue file');
  queueLib.queueSend('ic', 'a new file', { from: 'dev-t', root: I, node: 'n1' });
  ok(/· id n1-5\n/.test(fs.readFileSync(path.join(I, 'queues', 'ic.n1.queue.md'), 'utf8')), 'archive: and the next file goes on with the node\'s count, so no id comes back');
}

// ── a block id is one block in the whole hub ──
/* Counted per file, "id 39" stood in twelve headers of one hub, in four roles' queues, and an ack or
 * an answer that named it named any of them. Now `<node>-<N>`, N counted per node across queues. */
{
  const G = mktmp();
  const sendG = (role, node, text = 'order') => { queueLib.queueSend(role, text, { from: 'dev-t', root: G, node }); };
  const idsOf = (f) => [...fs.readFileSync(path.join(G, 'queues', f), 'utf8').matchAll(/ · id (\S+)$/gm)].map(m => m[1]);
  sendG('gu', 'fir'); sendG('gu', 'pine'); sendG('gv', 'fir'); sendG('gu', 'fir');
  ok(idsOf('gu.fir.queue.md').join() === 'fir-1,fir-3' && idsOf('gu.pine.queue.md').join() === 'pine-1' && idsOf('gv.fir.queue.md').join() === 'fir-2',
    'ids: two shards of one recipient on two nodes never share an id, and one node counts across every queue');
  await queueLib.queueWait('gu', { root: G, timeout: 0 });
  ok(queueLib.queueAck('gu', 'pine-1', { root: G }).id === 'pine-1' && queueLib.peekQueueDepthWithAcks('gu', { root: G }).unacked === 2 &&
    !fs.readFileSync(path.join(G, 'queues', 'gu.fir.acks'), 'utf8').includes('"acked"'), 'ids: an ack by the id takes exactly that one block');
  let amb = null; try { queueLib.queueAck('gu', 1, { root: G }); } catch (e) { amb = e.message; }
  ok(/ambiguous/.test(amb || '') && /fir-1/.test(amb) && /pine-1/.test(amb) && queueLib.peekQueueDepthWithAcks('gu', { root: G }).unacked === 2,
    'ids: a bare number two ids end in acks nothing, and the error names both');
  ok(queueLib.queueAck('gu', 3, { root: G }).id === 'fir-3' && queueLib.peekQueueDepthWithAcks('gu', { root: G }).unacked === 1,
    'ids: a bare number one id ends in is that id');

  // a file from before: its bare ids stay readable, and the new ones follow them
  fs.writeFileSync(path.join(G, 'queues', 'go.fir.queue.md'), '\n## 2026-10-01 10:00 · from dev-t · id 39\nold order\n');
  sendG('go', 'fir');
  ok(idsOf('go.fir.queue.md').join() === '39,fir-4', 'ids: an old file keeps its bare ids, and the next block is the node\'s');
  await queueLib.queueWait('go', { root: G, timeout: 0 });
  queueLib.queueAck('go', 39, { root: G });
  const left = queueLib.peekQueueDepthWithAcks('go', { root: G }).unackedBlocks.map(b => b.id);
  ok(left.join() === 'fir-4', `ids: an old block is acked by its bare number, and only it (${left.join()})`);
  ok(queueLib.idCompare(39, 'fir-1') < 0 && queueLib.idCompare('fir-2', 'fir-10') < 0 && queueLib.idCompare('fir-10', 'fir-9') > 0,
    'ids: in one file every bare id comes before the first node id, and node ids go by their number');

  // a counter lock held past the usual two seconds is waited out: the number still comes from the counter
  {
    const ctr = path.join(G, '.qstate', 'ids.oak');
    fs.mkdirSync(path.dirname(ctr), { recursive: true });
    fs.writeFileSync(ctr, '500\n'); fs.writeFileSync(ctr + '.lock', '');
    const holder = spawn(process.execPath, ['-e', `setTimeout(() => require('fs').unlinkSync(${JSON.stringify(ctr + '.lock')}), 2600)`], { stdio: 'ignore' });
    queueLib.queueSend('gheld', 'sent while the counter is held', { from: 'dev-t', root: G, node: 'oak' });
    await new Promise(res => holder.on('exit', res));
    const got = idsOf('gheld.oak.queue.md').join();
    ok(got === 'oak-501' && fs.readFileSync(ctr, 'utf8').trim() === '501',
      `ids: a send waits out a held counter lock and takes the counter's next number, not a scan's (${got})`);
  }

  // senders at once on one node take a number each: six processes, 25 sends each, each to its own role
  const lib = JSON.stringify(path.join(REPO, 'hub/lib/queue.mjs'));
  const procs = Array.from({ length: 6 }, (_, i) => new Promise(res => {
    const c = spawn(process.execPath, ['--input-type=module', '-e',
      `const q = await import(${lib}); for (let k = 0; k < 25; k++) q.queueSend('gp${i}', 'at once ' + k, { from: 'dev-t', root: ${JSON.stringify(G)}, node: 'elm' });`],
      { env: process.env, stdio: 'ignore' });
    c.on('exit', res);
  }));
  await Promise.all(procs);
  const par = Array.from({ length: 6 }, (_, i) => idsOf(`gp${i}.elm.queue.md`)).flat();
  ok(par.length === 150 && new Set(par).size === 150, `ids: 150 sends at once from six processes on one node take 150 numbers (${par.length}, ${new Set(par).size} distinct)`);
}

// ── a message is prose, not cargo ──
{
  const C = mktmp();
  const b64 = (n) => crypto.randomBytes(n).toString('base64');
  const qfile = path.join(C, 'queues', 'cg.cedar.queue.md');
  const size = () => { try { return fs.statSync(qfile).size; } catch { return 0; } };
  // refused, with the rule in the error, and nothing appended
  const refused = (text, re) => {
    const before = size();
    try { queueLib.queueSend('cg', text, { from: 'dev-t', root: C }); return false; }
    catch (e) { return re.test(e.message) && /prose, not cargo/.test(e.message) && /path, size and sha256sum/.test(e.message) && size() === before; }
  };
  const sent0 = (root, text) => { try { queueLib.queueSend('cg', text, { from: 'dev-t', root }); return true; } catch { return false; } };
  ok(refused(b64(1_700_000), /^message refused: 22\d{5} bytes, over the 16384-byte limit \(HUBD_MSG_MAX\)/),
    'cargo: a 2.3 MB base64 bundle is refused, nothing is appended, and the error names the rule');
  ok(refused('plain words '.repeat(1450), /^message refused: 17399 bytes, over the 16384-byte limit/), 'cargo: 17 KB of plain text is refused');
  ok(refused('Build done, the bundle:\n' + b64(2300) + '\nPlease apply it.', /carries a base64 or hex run of 3068 characters \(line 2\)/),
    'cargo: a 3 KB base64 line inside a normal message is refused, though the message is under the size limit');
  ok(refused('the key:\n' + b64(2300).replace(/(.{76})/g, '$1\n'), /carries a base64 or hex run/), 'cargo: base64 wrapped at 76 columns is one run');
  ok(refused('hex: ' + crypto.randomBytes(1100).toString('hex'), /carries a base64 or hex run of 2200/), 'cargo: a 2.2 KB hex run is refused');
  ok(refused('fix:\ndiff --git a/x.c b/x.c\n--- a/x.c\n+++ b/x.c\n', /carries a git diff \(line 2\)/), 'cargo: a git diff is refused at any size');
  // A diff is a diff wherever it starts: after prose on its own first line, indented, quoted, or
  // from `diff -u`, which writes no git header at all.
  const hunk = '--- a/x.c\n+++ b/x.c\n@@ -1,2 +1,2 @@\n-old\n+new\n';
  ok(refused('Here is the fix: diff --git a/x.c b/x.c\nindex 1..2 100644\n' + hunk, /carries a diff \(line 3\)/),
    'cargo: a diff whose git header sits after prose on the same line is refused at its hunk');
  ok(refused('the patch, indented:\n\n    diff --git a/x.c b/x.c\n    --- a/x.c\n', /carries a git diff \(line 3\)/), 'cargo: an indented git diff is refused');
  ok(refused('you wrote:\n> diff --git a/x.c b/x.c\n> --- a/x.c\n', /carries a git diff \(line 2\)/), 'cargo: a quoted git diff is refused');
  ok(refused('from diff -u:\n' + hunk.replace(/a\/x\.c/, 'x.c.orig').replace(/b\/x\.c/, 'x.c'), /carries a diff \(line 2\)/), 'cargo: a diff -u hunk with no git header is refused');
  ok(sent0(C, 'I compared them with diff --git off and found nothing.\n---\n+ a list item\n@@ is not a hunk here'),
    'cargo: prose that names diff --git mid-sentence, a ruler and a list item pass');
  ok(refused('# v2 git bundle\n1f2e3d refs/heads/main\n', /carries a git bundle/), 'cargo: a git bundle header is refused');
  ok(refused('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA\n-----END OPENSSH PRIVATE KEY-----', /carries a PEM block/), 'cargo: a PEM block is refused');
  const sent = (text) => { try { queueLib.queueSend('cg', text, { from: 'dev-t', root: C }); return true; } catch { return false; } };
  ok(sent('Dispatch: build the image on your node and report its sha256. '.repeat(32)), 'cargo: a 2 KB dispatch passes');
  ok(sent('bundle at /srv/out/x.bundle, 2318044 bytes, sha256 ' + 'ab12'.repeat(16)), 'cargo: path, size and sha256 — what the rule asks for — pass');
  ok(sent('short token ' + b64(1100) + ' and a ruler\n' + ('='.repeat(80) + '\n').repeat(40)), 'cargo: a 1.5 KB token and a long ruler pass');
  process.env.HUBD_MSG_MAX = '32768';
  ok(sent('plain words '.repeat(1450)), 'cargo: HUBD_MSG_MAX raises the size limit');
  delete process.env.HUBD_MSG_MAX;
  // the same rule for a report and for a task's text
  const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
  ok(/^report refused: it carries a git diff/.test(err(() => core.runReport({ project: 'cg', by: 'dev-t', text: 'FACT: built\ndiff --git a/y b/y' }))),
    'cargo: a report carrying a diff is refused');
  ok(/^task text refused: \d+ bytes, over the 16384-byte limit/.test(err(() => core.runTaskAdd({ project: 'cg', by: 'dev-t', text: 'x'.repeat(17000) }))),
    'cargo: a 17 KB task is refused');
  const t = core.runTaskAdd({ project: 'cg', by: 'dev-t', text: 'a task in prose' }).task;
  ok(/^task text refused: it carries a base64/.test(err(() => core.runTaskUpdate({ id: t.id, by: 'dev-t', text: b64(2300) }))),
    'cargo: a task update that pastes base64 into the text is refused');
  ok(err(() => core.runTaskUpdate({ id: t.id, by: 'dev-t', status: 'done', why: 'test: closed on what the test checked' })) === '', 'cargo: an update that leaves the text alone is not checked');
}

// ── a queue nobody reads takes no more ──
{
  const D = mktmp();
  const send = (role, text = 'order', root = D) => { try { queueLib.queueSend(role, text, { from: 'dev-t', root }); return ''; } catch (e) { return e.message; } };
  const blocks = (f) => (fs.readFileSync(path.join(D, 'queues', f), 'utf8').match(/^## /gm) || []).length;
  for (let i = 1; i <= 50; i++) send('dq', 'order ' + i);
  ok(queueLib.unreadLoad('dq', { root: D }).msgs === 50 && blocks('dq.cedar.queue.md') === 50, 'depth: 50 unread messages are taken');
  const e51 = send('dq', 'order 51');
  ok(/^queue full: dq already holds 50 unread message\(s\)/.test(e51) && /HUBD_QUEUE_MAX_MSGS/.test(e51) && /hub queue status dq/.test(e51),
    'depth: the 51st unread message is refused, and the error names the limit and where to look');
  {
    const u = queueLib.unreadLoad('dq', { root: D });
    ok(/They wait 50 in dq\.cedar\.queue\.md, unread since \d{4}-\d\d-\d\d \d\d:\d\d: no reader there/.test(e51) &&
      u.files.length === 1 && u.files[0].file === 'dq.cedar.queue.md' && u.files[0].msgs === 50,
      'depth: the refusal says which file the unread load waits in, and since when');
  }
  ok(blocks('dq.cedar.queue.md') === 50, 'depth: and nothing was appended');
  await queueLib.queueWait('dq', { root: D, timeout: 0 });
  fs.rmSync(path.join(D, 'queues', 'dq.cedar.acks'));   // the read position alone has to say it
  ok(send('dq', 'order 51') === '', 'depth: once the reader has taken them, the queue takes more');

  // a reader that leaves no mark (a hubd from before read marks) still leaves its acks in the mesh
  for (let i = 1; i <= 50; i++) send('da', 'order ' + i);
  fs.writeFileSync(path.join(D, 'queues', 'da.cedar.acks'), [...fs.readFileSync(path.join(D, 'queues', 'da.cedar.queue.md'), 'utf8').matchAll(/ · id (\S+)$/gm)]
    .map(m => JSON.stringify({ id: m[1], status: 'delivered', ts: '2026-10-03 10:00' })).join('\n') + '\n');
  ok(queueLib.unreadLoad('da', { root: D }).msgs === 0 && send('da') === '', 'depth: a block the ack log says was handed out is not unread');

  // blocks from before ids sit above the first acknowledged one, and a reader hands a file out in order
  const dl = path.join(D, 'queues', 'dl.cedar.queue.md');
  fs.writeFileSync(dl, Array.from({ length: 50 }, (_, i) => `\n## 2026-09-20 10:${String(i).padStart(2, '0')} · from dev-t\nold order ${i}\n`).join('') +
    '\n## 2026-10-01 10:00 · from dev-t · id 1\nthe first order with an id\n\n## 2026-10-01 10:05 · from dev-t\nappended by hand, never handed out\n');
  ok(queueLib.unreadLoad('dl', { root: D }).msgs === 52 && /^queue full: dl/.test(send('dl')), 'depth: with no position and no ack, every block is unread');
  fs.writeFileSync(path.join(D, 'queues', 'dl.cedar.acks'), JSON.stringify({ id: 1, status: 'delivered', ts: '2026-10-01 10:01' }) + '\n');
  ok(queueLib.unreadLoad('dl', { root: D }).msgs === 1 && send('dl') === '',
    'depth: a block the ack log names was reached past every block above it, those without an id too; only what follows it is unread');

  // a reader from before read marks: its cursor at the end with a watermark, no mark, no ack
  for (let i = 1; i <= 50; i++) send('dm', 'order ' + i);
  const dmText = fs.readFileSync(path.join(D, 'queues', 'dm.cedar.queue.md'), 'utf8');
  fs.writeFileSync(path.join(D, '.qstate', 'dm.cedar.queue.md.offset'), `${Buffer.byteLength(dmText)}\n${dmText.match(/^## .*$/gm).pop()}\n`);
  const elsewhere = (f) => {   // what a node without this cursor counts
    fs.renameSync(path.join(D, '.qstate'), path.join(D, '.qstate-away'));
    try { return f(); } finally { fs.renameSync(path.join(D, '.qstate-away'), path.join(D, '.qstate')); }
  };
  ok(queueLib.unreadLoad('dm', { root: D }).msgs === 0 && elsewhere(() => queueLib.unreadLoad('dm', { root: D }).msgs) === 50,
    'depth: a queue read to its end by a reader from before marks is empty on its node and full on every other');
  const idle = await queueLib.queueWait('dm', { root: D, timeout: 0 });
  const dmMark = (core.readJson(path.join(D, 'queues', 'read', 'dm.cedar.json'), {}).files || {})['dm.cedar.queue.md'] || {};
  ok(!idle.changed && dmMark.mark === dmText.match(/^## .*$/gm).pop() && elsewhere(() => queueLib.unreadLoad('dm', { root: D }).msgs) === 0,
    'depth: a wait with nothing new publishes the reader\'s position, and every node counts the queue read');

  // a broadcast role counts its furthest reader
  fs.writeFileSync(path.join(D, 'subscriber-roles.json'), '["db"]');
  for (let i = 1; i <= 50; i++) send('db', 'news ' + i);
  await queueLib.queueWait('db', { root: D, subscriber: 'p1', timeout: 0 });
  fs.rmSync(path.join(D, 'queues', 'db.cedar.acks'));
  ok(send('db', 'news 51') === '', 'depth: a broadcast role is as full as its furthest reader leaves it');

  process.env.HUBD_QUEUE_MAX_BYTES = '4096';
  ok(send('dbytes', 'b'.repeat(1500)) === '' && send('dbytes', 'b'.repeat(1500)) === '', 'depth: under the byte limit, sends pass');
  ok(/^queue full: dbytes already holds 2 unread message\(s\), \d+ bytes/.test(send('dbytes', 'b'.repeat(1500))),
    'depth: a send that would take the unread bytes past HUBD_QUEUE_MAX_BYTES is refused');
  delete process.env.HUBD_QUEUE_MAX_BYTES;

  fs.writeFileSync(path.join(T0, 'owner-roles.json'), '["downer"]');
  for (let i = 1; i <= 51; i++) send('downer', 'button ' + i);
  ok(queueLib.unreadLoad('downer', { root: D }).msgs === 51, 'depth: an owner role is never refused — a human reads the file, not a loop');
  fs.rmSync(path.join(T0, 'owner-roles.json'));

  process.env.HUBD_QUEUE_MAX_MSGS = '0';
  for (let i = 1; i <= 51; i++) send('doff', 'order ' + i);
  ok(queueLib.unreadLoad('doff', { root: D }).msgs === 51, 'depth: HUBD_QUEUE_MAX_MSGS=0 turns the count limit off');
  delete process.env.HUBD_QUEUE_MAX_MSGS;

  // the hub's own limit, and a role whose reader reads the file itself
  fs.writeFileSync(path.join(T0, 'limits.json'), JSON.stringify({ queue: { msgs: 5, exempt: ['dfile'] } }));
  for (let i = 1; i <= 5; i++) send('dcfg', 'order ' + i);
  ok(/^queue full: dcfg already holds 5 unread/.test(send('dcfg', 'order 6')), 'depth: queue.msgs in the hub\'s limits.json sets the limit');
  process.env.HUBD_QUEUE_MAX_MSGS = '6';
  ok(send('dcfg', 'order 6') === '', 'depth: a variable set on the node wins over the hub\'s limit');
  delete process.env.HUBD_QUEUE_MAX_MSGS;
  for (let i = 1; i <= 8; i++) send('dfile', 'order ' + i);
  ok(queueLib.unreadLoad('dfile', { root: D }).msgs === 8 && queueLib.queuesNearFull({ root: D }).some(q => q.role === 'dcfg') &&
    !queueLib.queuesNearFull({ root: D }).some(q => q.role === 'dfile'), 'depth: a role in queue.exempt is never refused and never listed');
  // its send is told hubd cannot see its reads, never that its reader stopped, even with an old read mark about
  fs.mkdirSync(path.join(D, 'queues', 'read'), { recursive: true });
  fs.writeFileSync(path.join(D, 'queues', 'read', 'dfile.elm.json'), JSON.stringify({ at: '2026-09-01 10:00', files: { 'dfile.cedar.queue.md': { offset: 10 } } }));
  const ex = queueLib.queueSendChecked('dfile', 'order 9', { from: 'head-x', root: D, newReader: true });
  ok(ex.readerUnseen === true && ex.inFile === 9 && ex.pending === undefined && !ex.readOn && /queue\.exempt/.test(ex.note) &&
    /cannot see what it has read/.test(ex.note) && !/stopped|never consumed/.test(ex.note),
    `send: to a role in queue.exempt the answer says hubd cannot see its reads, not that its reader stopped (${ex.note})`);
  fs.rmSync(path.join(D, 'queues', 'read', 'dfile.elm.json'));
  fs.rmSync(path.join(T0, 'limits.json'));
  const nx = queueLib.queueSendChecked('dfile', 'order 10', { from: 'head-x', root: D, newReader: true });
  ok(nx.pending === 10 && !nx.readerUnseen && /no node has left a read mark/.test(nx.note), 'send: out of queue.exempt, the same role gets the depth and the plain note again');

  // what doctor lists: 80% of a limit and up, fullest first
  const E = mktmp();
  for (const [role, n] of [['e39', 39], ['e40', 40], ['e50', 50]]) for (let i = 1; i <= n; i++) send(role, 'order ' + i, E);
  const near = queueLib.queuesNearFull({ root: E });
  ok(near.map(x => `${x.role}:${x.msgs}:${x.full}`).join() === 'e50:50:true,e40:40:false', `depth: queues at 80%+ of a limit are listed, full ones marked (${JSON.stringify(near)})`);

  // An escalation is never refused: a head's word to a fleet-rank role goes through a queue of 60
  // unread, where an order to a worker is refused with the code queue-full and the sender's trail
  // says whose queue was deaf.
  const F = mktmp();
  core.runResourceSet({ slug: 'dfleet', type: 'role', attrs: { rank: 'fleet', project: 'infra' }, by: 'dev-t' });
  core.runResourceSet({ slug: 'dhead', type: 'role', attrs: { rank: 'head', project: 'pq' }, by: 'dev-t' });
  process.env.HUBD_QUEUE_MAX_MSGS = '0';
  for (let i = 1; i <= 60; i++) { send('dfleet', 'escalation ' + i, F); send('dwork', 'order ' + i, F); }
  delete process.env.HUBD_QUEUE_MAX_MSGS;
  const sendAs = (role) => { try { queueLib.queueSend(role, 'one more', { from: 'dhead', root: F }); return null; } catch (e) { return e; } };
  ok(queueLib.unreadLoad('dfleet', { root: F }).msgs === 60 && sendAs('dfleet') === null && queueLib.unreadLoad('dfleet', { root: F }).msgs === 61,
    'escalation: a fleet-rank queue at 60 unread takes an escalation');
  const refused = sendAs('dwork');
  ok(refused && refused.code === 'queue-full' && refused.unread.msgs === 60 && /^queue full: dwork already holds 60 unread/.test(refused.message) &&
    /rank fleet, which is never refused/.test(refused.message), `escalation: an order to a worker at 60 unread is refused with the code queue-full (${refused && refused.code})`);
  const trail = () => core.journalTail('pq', 50).filter(e => e.kind === 'queue-full' && e.agent === 'dhead');
  ok(trail().length === 1 && /^queue full: dwork holds 60 unread message\(s\), \d+ bytes; a message from dhead to it was refused, not sent$/.test(trail()[0].text),
    `escalation: the refusal is a line in the sender's project journal, with the depth (${JSON.stringify(trail().map(e => e.text))})`);
  sendAs('dwork');
  ok(trail().length === 1, 'escalation: a retry within ten minutes adds no second line');
  const nf = queueLib.queuesNearFull({ root: F });
  ok(nf.find(x => x.role === 'dfleet')?.fleet === true && nf.find(x => x.role === 'dfleet').full && !nf.find(x => x.role === 'dwork').fleet,
    'escalation: doctor\'s list still shows a fleet-rank queue over the limit, marked as such');
  const c = cli(['queue', 'send', 'dwork', 'from the CLI', '--from', 'dhead', '--new-reader'], { env: { HUBD_QUEUE_DIR: F, HUBD_TEAM_DIR: F }, cwd: F });
  ok(c.code === 4 && /^Error \[queue-full\]: queue full: dwork/.test(c.stderr), `escalation: the CLI exits 4 and names the code (${c.code}, ${c.stderr.slice(0, 50)})`);
  const d = cli(['doctor'], { env: { HUBD_QUEUE_DIR: F, HUBD_TEAM_DIR: F }, cwd: F });
  ok(/dfleet: 61 msg, \d+B unread  — OVER THE LIMIT, not refused \(rank fleet/.test(d.out) && /dwork: 60 msg, \d+B unread  — FULL, sends to it are refused/.test(d.out),
    'escalation: and hub doctor shows both, each with what happens to a send');
  for (const r of ['dfleet', 'dhead']) fs.rmSync(path.join(T0, 'resources', r + '.md'), { force: true });
}

// ── the queue from the CLI: a roundtrip, what doctor sees of it, a second waiter, the sender rule ──
{
  const Q = mktmp(), hub = path.join(Q, 'hub'), team = path.join(Q, 'team'); fs.mkdirSync(team);
  const env = { HUBD_DIR: hub, HUBD_TEAM_DIR: team, HUBD_QUEUE_DIR: team };
  const q = (argv, more = {}) => cli(argv, { env: { ...env, ...more }, cwd: team });
  ok(q(['queue', 'send', 'smoketest', 'hello smoke', '--from', 'tester', '--new-reader']).code === 0, 'queue send: exit 0');
  const w1 = q(['queue', 'wait', 'smoketest', '--timeout', '0']);
  ok(w1.code === 0 && /hello smoke/.test(w1.out), 'queue wait: delivers what was sent, exit 0');
  const w2 = q(['queue', 'wait', 'smoketest', '--timeout', '0']);
  ok(w2.code === 2 && /NO_CHANGES/.test(w2.out), 'queue wait: a second wait finds nothing, exit 2 and NO_CHANGES');
  const bid = (w1.out.match(/ · id (\S+)/) || [])[1];
  const ak = q(['queue', 'ack', 'smoketest', bid || 'none']);
  ok(bid && ak.code === 0 && ak.out.includes(`ack ${bid}: acked`), `queue ack: the CLI acks a block it handled by its id (got ${ak.out.trim()})`);
  ok(q(['queue', 'ack', 'smoketest']).code !== 0, 'queue ack: without a block id it is a usage error');
  // a turn's blocks in one call: every id is acked, none dropped
  q(['queue', 'send', 'smoketest', 'two', '--from', 'tester']); q(['queue', 'send', 'smoketest', 'three', '--from', 'tester']);
  const ids2 = [...q(['queue', 'wait', 'smoketest', '--timeout', '0']).out.matchAll(/ · id (\S+)/g)].map(m => m[1]);
  const ak2 = q(['queue', 'ack', 'smoketest', ...ids2]);
  ok(ids2.length === 2 && ak2.code === 0 && ids2.every(id => ak2.out.includes(`ack ${id}: acked`)), `queue ack: several ids in one call, each acked (${ak2.out.trim().replace(/\n\s*/g, ' ')})`);
  ok(q(['queue', 'ack', 'smoketest', 'zz-404']).code === 1, 'queue ack: an id it cannot ack exits 1');
  // doctor reads the cursor the consumer really writes: a path it never wrote showed the full size
  ok(/smoketest.*pending 0B/.test(q(['doctor']).out), 'doctor: a consumed queue shows pending 0B');
  fs.writeFileSync(path.join(hub, 'limits.json'), JSON.stringify({ queue: { exempt: ['smoketest'] } }));
  ok(/send limit not applied to smoketest \(limits\.json queue\.exempt/.test(q(['doctor']).out), 'doctor: a role exempt from the send limit is named');
  fs.rmSync(path.join(hub, 'limits.json'));
  const bg = reap(spawn(process.execPath, [path.join(REPO, 'hub/cli.mjs'), 'queue', 'wait', 'smoketest', '--timeout', '6'], { env: { ...process.env, ...env }, cwd: team, stdio: 'ignore' }));
  const marker = path.join(team, '.qstate', 'smoketest.waiter');
  for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise(r => setTimeout(r, 50));
  ok(new RegExp(`live waiter: pid ${bg.pid}\\b`).test(q(['doctor']).out), 'doctor: a live waiter is shown with its pid');
  bg.kill(); await new Promise(r => bg.once('exit', r));
  // a second waiter on one cursor is told so, and still waits: the warning is advisory
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
  const w3 = q(['queue', 'wait', 'smoketest', '--timeout', '0']);
  ok(/another waiter/i.test(w3.stderr) && (w3.code === 0 || w3.code === 2), 'queue wait: another live waiter is a warning on stderr, and the wait still runs');
  fs.rmSync(marker, { force: true });
  const s0 = q(['queue', 'send', 'smoketest', 'no author', '--new-reader'], { HUBD_AGENT: '' });
  ok(s0.code !== 0 && /from required/.test(s0.out), 'queue send: refused without --from or HUBD_AGENT, and the error names the flag');
  ok(q(['queue', 'send', 'smoketest', 'floored', '--new-reader'], { HUBD_AGENT: 'dev-smoke' }).code === 0, 'queue send: HUBD_AGENT floors an omitted --from');
  // a file sent as the message: 20 KB is refused with the rule, 2 KB goes
  const fileSend = (bytes) => cli(['queue', 'send', 'smokefile', '-', '--from', 'tester', '--new-reader'], { env, cwd: team, input: 'line of a log file\n'.repeat(Math.ceil(bytes / 19)).slice(0, bytes) });
  const big = fileSend(20480);
  ok(big.code === 1 && /^Error: message refused: \d+ bytes, over the 16384-byte limit \(HUBD_MSG_MAX\)\. A message is prose, not cargo: put the artifact in a file on your node and send its path, size and sha256sum\./m.test(big.stderr),
    'queue send: a 20 KB file is refused, exit 1, and the error says where the artifact goes');
  ok(!fs.existsSync(path.join(team, 'queues')) || !fs.readdirSync(path.join(team, 'queues')).some(f => f.startsWith('smokefile.')), 'queue send: and no queue file was written for it');
  ok(fileSend(2048).code === 0, 'queue send: a 2 KB dispatch from a file goes');
  // doctor says a queue is filling before its senders are refused
  for (let i = 1; i <= 41; i++) queueLib.queueSend('smokefull', 'order ' + i, { from: 'dev-t', root: team });
  const dr = q(['doctor']).out;
  ok(/1 queue\(s\) at 80%\+ of the send limit \(50 messages \/ 262144 bytes unread\)  WARNING/.test(dr) && /smokefull: 41 msg, \d+B unread\n/.test(dr),
    'doctor: a queue at 80% of the send limit is a warning, with the role and its unread count');
}

/* ── a file cut between the stat and the read ──
 * The cursor moves to the size taken by stat; the read comes after it. A sync that checks out a
 * shorter version in between left the read short, and the reader handed out the bytes it got plus
 * the uninitialised end of its buffer, then put the cursor past bytes it never read. */
{
  const SR = mktmp();
  fs.mkdirSync(path.join(SR, 'queues'), { recursive: true });
  fs.mkdirSync(path.join(SR, '.qstate'), { recursive: true });
  const srQ = path.join(SR, 'queues', 'cut.n1.queue.md');
  const srOff = path.join(SR, '.qstate', 'cut.n1.queue.md.offset');
  const line = "\t@printf 'include_dir=%s/usr/include\\nsys_include_dir=%s/usr/include\\ncrt_dir=%s/usr/lib\\nmsvc_lib_dir=\\nkernel32_lib_dir=\\ngcc_dir=\\n' \\ $(SYSROOT) \"$(FLAGS)\" `x` 100% > $(LIBC_TXT) && echo \"written: $@\"";
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const first = '\n## 2026-09-04 10:00 · from alice\nfirst\n';
  const full = first + `\n## 2026-09-04 10:01 · from alice\n${line}\n${line}\n`;
  fs.writeFileSync(srQ, first);
  ok((await queueLib.queueWait('cut', { timeout: 0, root: SR })).changed, 'short read: the first block is delivered');
  const offBefore = parseInt(fs.readFileSync(srOff, 'utf8'), 10);
  fs.writeFileSync(srQ, full);
  // The swap lands between drainFile's stat and readTail's open: the file is replaced by a version
  // cut in the middle of the second block, as a checkout would leave it.
  const realOpen = fs.openSync;
  let armed = true;
  fs.openSync = function (p, flags, ...rest) {
    if (armed && p === srQ && (flags === 'r' || flags === undefined)) {
      armed = false;
      fs.writeFileSync(srQ + '.tmp', full.slice(0, first.length + 60));
      fs.renameSync(srQ + '.tmp', srQ);
    }
    return realOpen.call(fs, p, flags, ...rest);
  };
  let cut;
  try { cut = await queueLib.queueWait('cut', { timeout: 0, root: SR }); } finally { fs.openSync = realOpen; }
  ok(!armed, 'short read: the test did cut the file under the reader');
  ok(!cut.changed, `short read: nothing is handed out from a read that came up short (got ${JSON.stringify(String(cut.text || '').slice(-40))})`);
  ok(parseInt(fs.readFileSync(srOff, 'utf8'), 10) === offBefore, 'short read: and the cursor stays where it was');
  fs.writeFileSync(srQ, full);
  const after = await queueLib.queueWait('cut', { timeout: 0, root: SR });
  const lines = String(after.text || '').split('\n').filter(l => l === line);
  ok(after.changed && lines.length === 2 && lines.every(l => sha(l) === sha(line) && Buffer.byteLength(l) === Buffer.byteLength(line)),
    `short read: once the file is whole, the block arrives byte for byte (${Buffer.byteLength(line)}-byte lines, sha256 equal)`);
  fs.rmSync(SR, { recursive: true, force: true });
}

// ── hub queue list: the owner's queue holds only what still asks for him ──
// 17.12: the owner reads his queue by looking, so nothing in it was ever "read" — 64 blocks from
// 02.12 on, one head's request about one task seven times. A later block of the same sender about
// the same task replaces the earlier one there; a block about a closed task is not pending anywhere.
{
  const O = mktmp();
  core.setHubBase(O); core.ensureHubDirs();
  fs.writeFileSync(path.join(O, 'owner-roles.json'), JSON.stringify(['boss']));
  const live = core.runTaskAdd({ project: 'p', by: 'head-a', text: 'owner logs in once' }).task.id;
  const gone = core.runTaskAdd({ project: 'p', by: 'head-a', text: 'owner picks a name' }).task.id;
  const s = (role, text, from, task) => queueLib.queueSendBlock(role, text, { from, root: O, task }).id;
  const a1 = s('boss', 'please log in', 'head-a', live);
  const a2 = s('boss', 'please log in, still waiting', 'head-a', live);
  const b1 = s('boss', 'i need the login too', 'head-b', live);
  s('boss', 'pick a name', 'head-a', gone);
  s('boss', 'a note with no task', 'head-a');
  s('wk', 'order about the login', 'head-a', live);
  s('wk', 'amendment about the login', 'head-a', live);
  core.runTaskUpdate({ id: gone, status: 'done', why: 'test: the owner named it', by: 'head-a' });
  const all = queueLib.queueList('boss', { root: O });
  const byId = new Map(all.map(b => [b.id, b]));
  ok(all.length === 5 && byId.get(a1).supersededBy === a2 && !byId.get(a2).supersededBy && !byId.get(b1).supersededBy,
    `queue list: in an owner queue a later block of the same sender about the same task replaces the earlier (${JSON.stringify(all.map(b => [b.id, b.supersededBy || '', b.closed || false]))})`);
  const pend = queueLib.queueList('boss', { root: O, pendingOnly: true }).map(b => b.text);
  ok(pend.join('|') === 'please log in, still waiting|i need the login too|a note with no task',
    `queue list: --pending leaves out the replaced block and the closed task's (${JSON.stringify(pend)})`);
  ok(queueLib.queueList('wk', { root: O, pendingOnly: true }).length === 2,
    'queue list: to a worker a later block about the same task is an amendment, and both stay pending');
  fs.rmSync(O, { recursive: true, force: true });
}

// ── hub queue list: the blocks looked at, nothing read ──
{
  const L = mktmp();
  const send = (role, text) => queueLib.queueSend(role, text, { from: 'head-l', root: L });
  const snap = () => { const st = path.join(L, '.qstate'), rd = path.join(L, 'queues', 'read');
    const all = (d) => { try { return fs.readdirSync(d, { recursive: true }).sort().map(f => { const p = path.join(d, f);
      return fs.statSync(p).isFile() ? f + '=' + fs.readFileSync(p, 'utf8') : f; }).join('|'); } catch { return ''; } };
    return all(st) + '#' + all(rd); };
  send('lv', 'first order'); send('lv', 'second order');
  await queueLib.queueWait('lv', { root: L, timeout: 0 });
  send('lv', 'third order'); send('lv', 'fourth order\n## not a header, a line of the body');
  const before = snap(), readTo = queueLib.queueLedger({ root: L, role: 'lv' }).roles[0].files[0].readTo;
  const all = queueLib.queueList('lv', { root: L });
  ok(all.length === 4 && all.map(b => b.pending).join() === 'false,false,true,true' && all[3].text.endsWith('a line of the body') &&
    all.every(b => b.role === 'lv' && b.node === 'cedar' && b.from === 'head-l' && b.files.length === 1),
    `queue list: every block as data, the ones past the read position pending (${JSON.stringify(all.map(b => [b.text.slice(0, 6), b.pending]))})`);
  ok(queueLib.queueList('lv', { root: L, pendingOnly: true }).map(b => b.text.split('\n')[0]).join() === 'third order,fourth order' &&
    queueLib.queueList('lv', { root: L, last: 1 }).length === 1 && queueLib.queueList('lv', { root: L, sinceMs: Date.now() + 3600000 }).length === 0,
    'queue list: --pending keeps what is unread, -n the newest, --since the window');
  ok(snap() === before && queueLib.queueLedger({ root: L, role: 'lv' }).roles[0].files[0].readTo === readTo,
    'queue list: no cursor, mark or ack is written, and the read position is where it was');
  const w = await queueLib.queueWait('lv', { root: L, timeout: 0 });
  ok(w.changed && /third order/.test(w.text) && /fourth order/.test(w.text) && !/first order/.test(w.text),
    'queue list: the reader still gets what was listed, and only that');
  ok(queueLib.queueList('lv', { root: L, pendingOnly: true }).length === 0, 'queue list: after the read, nothing is pending');
  // a block whole in two files, as a union merge leaves it, is listed once with both files
  fs.copyFileSync(path.join(L, 'queues', 'lv.cedar.queue.md'), path.join(L, 'queues', 'lv.elm.queue.md'));
  const twice = queueLib.queueList('lv', { root: L });
  ok(twice.length === 4 && twice.every(b => b.files.join() === 'lv.cedar.queue.md,lv.elm.queue.md') && twice.every(b => b.pending === true),
    'queue list: a copy in another file is one block with both files, pending while any copy is unread');
  // a broadcast role has a position per reader
  fs.writeFileSync(path.join(L, 'subscriber-roles.json'), '["lb"]');
  send('lb', 'news one');
  await queueLib.queueWait('lb', { root: L, subscriber: 'r1', timeout: 0 });
  send('lb', 'news two');
  ok(queueLib.queueList('lb', { root: L }).every(b => b.pending === null) &&
    queueLib.queueList('lb', { root: L, as: 'r1' }).map(b => b.pending).join() === 'false,true' &&
    queueLib.queueList('lb', { root: L, as: 'r2' }).map(b => b.pending).join() === 'true,true',
    'queue list: a broadcast block is pending per reader, --as names it, and without it nobody\'s');
  ok(queueLib.queueList(['lv', 'lb'], { root: L }).length === 6, 'queue list: several roles in one call');
  const env = { HUBD_QUEUE_DIR: L, HUBD_TEAM_DIR: L };
  {
    // Without --as nothing of a broadcast role is pending, which read as "nothing waits" while a
    // send to it was refused as full: the CLI says so, with what lies past every reader.
    const n = cli(['queue', 'list', 'lb', '--pending'], { env, cwd: L });
    ok(n.code === 0 && /0 block\(s\)/.test(n.stdout) && /note: lb is a broadcast role.*--as <subscriber>.*Past every reader: 1 message\(s\) — 1 in lb\.\w[\w-]*\.queue\.md, unread since/s.test(n.stdout),
      `queue list --pending: a broadcast role without --as says pending is per reader, and what lies past every reader (${n.stdout.slice(-200)})`);
    const st = cli(['queue', 'status', 'lb'], { env, cwd: L });
    ok(/unread past every reader \(what a send is refused on\): 1 message\(s\)/.test(st.stdout),
      `queue status: a broadcast role shows the count a send is refused on (${st.stdout.slice(0, 300)})`);
  }
  const c = cli(['queue', 'list', 'lb', '--as', 'r1', '--pending'], { env, cwd: L });
  ok(c.code === 0 && /^## \S+ \S+ · from head-l · id cedar-\d+   \[lb\.cedar, pending\]\nnews two\n/m.test(c.stdout) && !/news one/.test(c.stdout) &&
    /1 block\(s\), 1 pending; listed, not read/.test(c.stdout), `queue list: the CLI prints the header, where and whether pending (${c.stdout.slice(0, 120)})`);
  const j = cli(['queue', 'list', 'lv', '--json', '-n', '2'], { env, cwd: L });
  ok(j.code === 0 && JSON.parse(j.stdout).blocks.length === 2, 'queue list: --json gives the blocks');
  ok(cli(['queue', 'list'], { env, cwd: L }).code === 1 && cli(['queue', 'list', 'lv', '-n', '0'], { env, cwd: L }).code === 1,
    'queue list: no role, or a count of 0, is refused');
}

/* ── A queue nobody reads is refused at the send ──
 * A hook refused such a send for one client; every other client wrote into it in silence, and
 * orders sat for days. hubd refuses it itself when it sees no reader at all. */
{
  const NR = mktmp();
  core.setHubBase(NR); core.ensureHubDirs();
  const e = { HUBD_DIR: NR, HUBD_TEAM_DIR: NR, HUBD_QUEUE_DIR: NR };
  // a hub with no role cards cannot tell a typo from a role not started: it sends as before
  ok(cli(['queue', 'send', 'worker', 'first order', '--from', 'dev-t'], { env: e, cwd: NR }).code === 0, 'no reader: a hub with no role cards sends as before');
  core.runResourceSet({ slug: 'relay-head', type: 'role', attrs: { rank: 'head', project: 'relay' }, by: 'owner' });
  const probe = cli(['queue', 'send', 'zzz-no-reader-probe', 'x', '--from', 'dev-t'], { env: e, cwd: NR });
  ok(probe.code !== 0 && /\[no-reader\]: queue "zzz-no-reader-probe" has no reader/.test(probe.out) && /--new-reader/.test(probe.out) &&
    !(fs.existsSync(path.join(NR, 'queues')) ? fs.readdirSync(path.join(NR, 'queues')) : []).some(f => f.startsWith('zzz-no-reader-probe')),
    `no reader: the send is refused, says how to send to a role about to start, and writes nothing (${probe.code})`);
  ok(cli(['queue', 'send', 'zzz-new-role', 'first order', '--from', 'dev-t', '--new-reader'], { env: e, cwd: NR }).code === 0,
    'no reader: --new-reader sends to a role whose first session is coming');
  const err = (role, opts = {}) => { try { queueLib.queueSendChecked(role, 'x', { from: 'dev-t', root: NR, ...opts }); return ''; } catch (x) { return x.code || x.message; } };
  ok(err('zzz-mcp') === 'no-reader' && err('zzz-mcp', { newReader: true }) === '', 'no reader: the same through the library, and newReader lets it through');
  ok(err('owner') === '', 'no reader: the owner\'s queue is never refused');
  core.runResourceSet({ slug: 'relay-dev', type: 'role', attrs: { rank: 'worker', project: 'relay' }, by: 'owner' });
  ok(err('relay-dev') === '', 'no reader: a role on record is sent to before its first read');
  core.runHeartbeat({ agent: 'night-worker', role: 'night-worker', status: 'waiting' });
  ok(err('night-worker') === '', 'no reader: a role with a session present is sent to');
  queueLib.queueSendChecked('reader-x', 'first', { from: 'dev-t', root: NR, newReader: true });
  queueLib.queueWaitOnce ? queueLib.queueWaitOnce('reader-x', { root: NR }) : cli(['queue', 'wait', 'reader-x', '--timeout', '1'], { env: e, cwd: NR });
  ok(err('reader-x') === '', 'no reader: a queue read once is a queue with a reader');
  // read is not handled: status says what was delivered and never acked, apart from the history
  const st = cli(['queue', 'status', 'reader-x'], { env: e, cwd: NR }).out;
  ok(/read: 1 \(a block read counts as handled/.test(st) && !/not handled/.test(st), `status: a block read counts as handled (task 387) (${st.split('\n')[1]})`);
  const ackId = (fs.readFileSync(path.join(NR, 'queues', fs.readdirSync(path.join(NR, 'queues')).find(f => /^reader-x\..*queue\.md$/.test(f))), 'utf8').match(/· id (\S+)/) || [])[1];
  cli(['queue', 'ack', 'reader-x', ackId], { env: e, cwd: NR });
  const st2 = cli(['queue', 'status', 'reader-x'], { env: e, cwd: NR }).out;
  ok(/read: 1 .*; acked: 1/.test(st2), `status: an ack, where a runner sends one, is counted apart (${ackId}: ${st2})`);
  // forward: the block goes whole, under one line that says who passed it on
  const long = 'point 1: gate-head needs the port list by noon\npoint 2: and the TLS cert path\n  indented, kept as is';
  const sent = queueLib.queueSendChecked('reader-x', long, { from: 'dispatch-a', root: NR, task: undefined });
  const fid = (fs.readFileSync(path.join(NR, 'queues', fs.readdirSync(path.join(NR, 'queues')).find(f => /^reader-x\..*queue\.md$/.test(f))), 'utf8').match(/· id (\S+)/g) || []).pop().slice(5);
  const fw = cli(['queue', 'forward', fid, 'relay-dev', '--from', 'team-dispatch', '--note', 'yours, not mine'], { env: e, cwd: NR });
  const got = fs.readFileSync(path.join(NR, 'queues', fs.readdirSync(path.join(NR, 'queues')).find(f => /^relay-dev\..*queue\.md$/.test(f))), 'utf8');
  ok(fw.code === 0 && new RegExp(`FORWARDED by team-dispatch from queue reader-x · first sent .* by dispatch-a · id ${fid} · yours, not mine\n${long.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(got),
    `forward: the block arrives whole under one forward line (${fw.out.trim()})`);
  ok(sent && cli(['queue', 'forward', fid, 'zzz-nobody', '--from', 'team-dispatch'], { env: e, cwd: NR }).code === 5, 'forward: to a queue with no reader it is refused like a send');
  ok(cli(['queue', 'forward', 'nope-99', 'relay-dev', '--from', 'team-dispatch'], { env: e, cwd: NR }).code !== 0, 'forward: a block that is not there is an error');
  ok(/not a valid role|role/i.test(err('../escaped')) && err('../escaped') !== 'no-reader', 'no reader: a name that is no role is refused as such first');
  // a reader that stopped: last read anywhere over the stale limit ago, nobody alive, no card
  {
    const qd = path.join(NR, 'queues');
    const old = '2026-09-01 10:00';
    fs.writeFileSync(path.join(qd, 'gone-role.elm.queue.md'), '\n## 2026-09-01 09:00 · from dev-t · id elm-1\nold order\n');
    fs.writeFileSync(path.join(qd, 'gone-role.elm.acks'), JSON.stringify({ id: 'elm-1', status: 'acked', ts: old }) + '\n');
    const msg = (role, opts = {}) => { try { queueLib.queueSendChecked(role, 'x', { from: 'dev-t', root: NR, ...opts }); return ''; } catch (x) { return x.message; } };
    const m = msg('gone-role');
    ok(/has no reader: it was last read 2026-09-01 10:00 \(over 7 days ago\)/.test(m) && /not to the name a message was signed with/.test(m),
      `stale reader: last read over 7 days ago, nobody alive, no card — refused, with when (${m.slice(0, 90)})`);
    ok(msg('gone-role', { newReader: true }) === '', 'stale reader: --new-reader still sends');
    // an old dead presence does not count; a live one does
    core.runHeartbeat({ agent: 'gone-role', role: 'gone-role', status: 'waiting' });
    ok(msg('gone-role') === '', 'stale reader: a session of the role alive now is a reader, old ack or not');
    const pres = path.join(NR, 'presence');
    for (const f of fs.existsSync(pres) ? fs.readdirSync(pres) : []) { const pf = path.join(pres, f); try { const j = JSON.parse(fs.readFileSync(pf, 'utf8')); if (j && (j.agent === 'gone-role' || j.role === 'gone-role')) fs.rmSync(pf); } catch {} }
    core.runHeartbeat({ agent: 'gone-role', role: 'gone-role', status: 'done', ttlMin: 0 });
    ok(/last read 2026-09-01/.test(msg('gone-role')), 'stale reader: a session that has gone is no reader');
    // a fresh ack on any node file is a reader
    fs.writeFileSync(path.join(qd, 'gone-role.oak.acks'), JSON.stringify({ id: 'oak-1', status: 'delivered', ts: core.now() }) + '\n');
    ok(msg('gone-role') === '', 'stale reader: a fresh ack from any node is a reader');
    fs.rmSync(path.join(qd, 'gone-role.oak.acks'));
    // the limit is the hub's: rules.json laws['queue-reader-stale'].days
    fs.writeFileSync(path.join(NR, 'rules.json'), JSON.stringify({ laws: { 'queue-reader-stale': { days: 10000 } } }));
    ok(queueLib.readerStaleDays() === 10000 && msg('gone-role') === '', 'stale reader: the limit is read from rules.json');
    fs.rmSync(path.join(NR, 'rules.json'));
    // a card says the name is a role, not that anything reads it: a stale queue stays refused, and says how to switch it off
    core.runResourceSet({ slug: 'gone-role', type: 'role', attrs: { rank: 'worker', project: 'relay' }, by: 'owner' });
    const mc = msg('gone-role');
    ok(/last read 2026-09-01/.test(mc) && /its role card says it runs/.test(mc) && /hub role off gone-role/.test(mc),
      `stale reader: a role on record that stopped reading is refused, with how to switch it off (${mc.slice(0, 120)})`);
    ok(msg('gone-role', { newReader: true }) === '', 'stale reader on record: --new-reader still sends');
    // a retired card is a role gone: refused like off, toward the role that replaced it
    core.runResourceSet({ slug: 'gone-role', type: 'role', attrs: { status: 'retired', replaced_by: '[[relay-dev]] — the owner moved it' }, by: 'owner' });
    const mr = msg('gone-role', { newReader: true });
    ok(/role gone-role is retired/.test(mr) && /address relay-dev instead/.test(mr), `retired: refused, toward the role in replaced_by (${mr.slice(0, 120)})`);
    ok(core.roleOffState('gone-role')?.heir === 'relay-dev', 'retired: roleOffState names the successor');
    core.runResourceSet({ slug: 'gone-role', type: 'role', attrs: { status: 'live', replaced_by: '' }, by: 'owner' });
    core.runResourceSet({ slug: 'gone-role', type: 'role', attrs: { status: 'off' }, by: 'owner' });
    ok(/switched off/.test(msg('gone-role')), 'stale reader: a role switched off on its card is no reader (refused as switched off)');
  }
  // a reply about a task acks what the replier was sent about it; the figures say what is recent
  {
    const tk = core.runTaskAdd({ project: 'relay', text: 'the relay drops a frame under load', by: 'dev-t' }).task.id;
    queueLib.queueSendChecked('relay-dev', 'look at the dropped frame', { from: 'relay-head-x', root: NR, task: tk, newReader: true });
    queueLib.queueSendChecked('relay-dev', 'and something else, no task', { from: 'relay-head-x', root: NR });
    cli(['queue', 'wait', 'relay-dev', '--timeout', '0'], { env: e, cwd: NR });
    const before = queueLib.getUnacked('relay-dev', { root: NR });
    ok(before.total >= 2 && before.recent >= 2 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(before.oldest || ''), `unacked: the total, what came in the last day, and the oldest (${before.total}/${before.recent}/${before.oldest})`);
    const rep = queueLib.queueSendChecked('relay-head-x', 'found it: the ring buffer wraps early', { from: 'relay-dev', root: NR, task: tk, newReader: true });
    const after = queueLib.getUnacked('relay-dev', { root: NR });
    ok((rep.repliedAcked || []).length === 1 && after.total === before.total - 1, `reply is an ack: relay-dev answering about ${tk} acks the block it got about it, not the other (${JSON.stringify(rep.repliedAcked)})`);
    ok(rep.unackedDay === undefined && typeof rep.pending === 'number', 'send: the reply carries what is pending, not what is unacked');
  }
}


// ── a report addressed to a role reaches its queue (task 383) ──
{
  const RQ = mktmp();
  const prevDir = process.env.HUBD_TEAM_DIR; process.env.HUBD_TEAM_DIR = RQ;
  core.setHubBase(RQ); core.ensureHubDirs();
  core.runResourceSet({ slug: 'mesh-orchestrator', type: 'role', attrs: { rank: 'fleet' }, by: 'owner' });
  core.runResourceSet({ slug: 'shop-head', type: 'role', attrs: { rank: 'head', project: 'shop' }, by: 'owner' });
  const r1 = core.runReport({ project: 'shop', by: 'shop-head', to: 'orchestrator', text: 'COMM: where do the keys of the free tiers live on the node?' });
  const pend = queueLib.peekQueueDepth('mesh-orchestrator', { root: RQ });
  const qtext = fs.readdirSync(path.join(RQ, 'queues')).filter(f => f.startsWith('mesh-orchestrator.') && f.endsWith('.queue.md')).map(f => fs.readFileSync(path.join(RQ, 'queues', f), 'utf8')).join('');
  ok(r1.delivered && r1.delivered[0].to === 'mesh-orchestrator' && r1.delivered[0].asGiven === 'orchestrator' && pend.pending === 1 &&
    /from shop-head/.test(qtext) && /report by shop-head on shop \(journal /.test(qtext) && /keys of the free tiers/.test(qtext),
    `report to=orchestrator: the COMM line is pending in the queue of the one fleet role named so, from the report's author (${JSON.stringify(r1.delivered)}, pending ${pend.pending})`);
  const card = fs.readFileSync(path.join(RQ, 'projects', 'shop.md'), 'utf8');
  ok(/keys of the free tiers/.test(card) && core.journalTail('shop', 20).some(e => /keys of the free tiers|card reported/.test(e.text)), 'and the card and the journal hold it as before');
  const r2 = core.runReport({ project: 'shop', by: 'shop-head', text: 'TO: shop-head\nCOMM: a note to myself on the next release' });
  ok(r2.delivered && r2.delivered[0].to === 'shop-head', 'a TO: line addresses it the same way');
  const r3 = core.runReport({ project: 'shop', by: 'shop-head', to: 'nobody-here', text: 'COMM: a question for a role that does not exist' });
  ok(!r3.delivered && r3.undelivered[0].to === 'nobody-here' && /not delivered: nobody-here/.test(r3.undeliveredNote) && /hub_queue_send/.test(r3.undeliveredNote) &&
    !fs.readdirSync(path.join(RQ, 'queues')).some(f => f.startsWith('nobody-here')),
    'to=<unknown>: the reply says it was not delivered and nothing is queued');
  const r4 = core.runReport({ project: 'shop', by: 'shop-head', to: 'fleet', text: 'COMM: for every reader' });
  ok(!r4.delivered && !r4.undelivered, 'to=fleet stays a journal addressee: no queue, no warning');
  // a head's blocked report with no addressee: the role card says who is above it
  const r5 = core.runReport({ project: 'shop', by: 'shop-head', kind: 'blocked', text: 'FACT: the stand is down, the next step is the fleet\'s' });
  ok(!r5.delivered && /reached no queue/.test(r5.undeliveredNote || '') && /head:/.test(r5.undeliveredNote || ''),
    `blocked from a head whose card names no head: — the reply says it reached no queue (${r5.undeliveredNote})`);
  core.runResourceSet({ slug: 'shop-head', type: 'role', attrs: { rank: 'head', project: 'shop', head: '[[mesh-orchestrator]]' }, by: 'owner' });
  const before = queueLib.peekQueueDepth('mesh-orchestrator', { root: RQ }).pending;
  const r6 = core.runReport({ project: 'shop', by: 'shop-head', kind: 'blocked', text: 'FACT: the stand is down, the next step is the fleet\'s' });
  ok(r6.delivered && r6.delivered[0].to === 'mesh-orchestrator' && r6.routedBlocked === 'mesh-orchestrator' &&
    queueLib.peekQueueDepth('mesh-orchestrator', { root: RQ }).pending === before + 1,
    `blocked from a head with head: on its card — delivered to that role's queue (${JSON.stringify(r6.delivered)})`);
  const r7 = core.runReport({ project: 'shop', by: 'shop-head', kind: 'note', text: 'FACT: an ordinary fact' });
  ok(!r7.delivered && !r7.undeliveredNote, 'a note from the same head with no addressee is not routed');
  core.runResourceSet({ slug: 'shop-dev', type: 'role', attrs: { rank: 'worker', project: 'shop', head: '[[shop-head]]' }, by: 'owner' });
  const r8 = core.runReport({ project: 'shop', by: 'shop-dev', kind: 'blocked', text: 'FACT: waiting on the head' });
  ok(!r8.delivered && !r8.undeliveredNote, "a worker's blocked report is not routed: its head's sensor reads the journal by author");
  const r9 = core.runReport({ project: 'shop', by: 'shop-head', kind: 'blocked', private: true, text: 'a private aside' });
  ok(!r9.delivered, 'a private blocked report stays local');
  if (prevDir === undefined) delete process.env.HUBD_TEAM_DIR; else process.env.HUBD_TEAM_DIR = prevDir;
  core.setHubBase(T0); core.ensureHubDirs();
}


// ── a report that closes a task answers the blocks its author was sent about it ──
// The block about T is acked by a DONE: #T the hub took (closed now, or closed already), as by a send about T;
// a DONE: it refused, and a report with no DONE:, answer nothing.
{
  const DQ = mktmp();
  const prevDir = process.env.HUBD_TEAM_DIR; process.env.HUBD_TEAM_DIR = DQ;
  core.setHubBase(DQ); core.ensureHubDirs();
  core.runResourceSet({ slug: 'dn-head', type: 'role', attrs: { rank: 'head', project: 'dn' }, by: 'owner' });
  for (const w of ['dn-dev', 'dn-other']) core.runResourceSet({ slug: w, type: 'role', attrs: { rank: 'worker', project: 'dn', head: '[[dn-head]]' }, by: 'owner' });
  const add = (text, assignee) => core.runTaskAdd({ project: 'dn', text, by: 'dn-head', assignee }).task.id;
  const tA = add('build the A part of the relay', 'dn-dev'), tB = add('build the B part of the relay', 'dn-dev');
  const tC = add('build the C part of the relay', 'dn-other'), tD = add('build the D part of the relay', 'dn-dev');
  const send = (role, task, what) => queueLib.queueSendChecked(role, what, { from: 'dn-head', root: DQ, task, newReader: true });
  // the tasks a role was sent about and has not acked, read from the headers of its blocks
  const waiting = (role) => {
    const qd = path.join(DQ, 'queues');
    const heads = fs.readdirSync(qd).filter(f => f.startsWith(role + '.') && f.endsWith('.queue.md'))
      .flatMap(f => fs.readFileSync(path.join(qd, f), 'utf8').split('\n')).filter(l => l.startsWith('## '));
    return queueLib.getUnacked(role, { root: DQ }).blocks
      .map(b => { const h = heads.find(l => new RegExp(`· id ${b.id}(\\s|$)`).test(l)); const m = h && /· task #(\S+)/.exec(h); return m ? m[1] : '?'; }).sort();
  };
  for (const t of [tA, tB, tC, tD]) send('dn-dev', t, `take #${t}`);
  send('dn-other', tB, `look at #${tB} too`);
  await queueLib.queueWait('dn-dev', { timeout: 0, root: DQ });
  await queueLib.queueWait('dn-other', { timeout: 0, root: DQ });
  const all = [tA, tB, tC, tD].map(String).sort();
  ok(JSON.stringify(waiting('dn-dev')) === JSON.stringify(all), `report acks: dn-dev holds four blocks, one per task (${JSON.stringify(waiting('dn-dev'))})`);

  const fact = core.runReport({ project: 'dn', by: 'dn-dev', task: tD, text: `FACT: #${tD} builds, the frames are 5 of 5` });
  ok(!fact.repliedAcked && waiting('dn-dev').length === 4, 'report acks: a FACT: about the task answers nothing');

  const notYours = core.runReport({ project: 'dn', by: 'dn-dev', text: `DONE: #${tC}\nFACT: the C part builds, ls build/ shows 5 frames` });
  ok(notYours.doneNotYours && !notYours.done.length && !notYours.repliedAcked && waiting('dn-dev').length === 4,
    `report acks: a DONE: the hub refused (the task is another role's) acks nothing (${JSON.stringify(notYours.doneNotYours)})`);
  const noGround = core.runReport({ project: 'dn', by: 'dn-dev', text: `DONE: #${tD}` });
  ok(noGround.doneNoGround && !noGround.repliedAcked && waiting('dn-dev').length === 4, 'report acks: a DONE: with no ground, refused, acks nothing');
  const missed = core.runReport({ project: 'dn', by: 'dn-dev', text: 'DONE: #99999\nFACT: a typo of an id that no task has' });
  ok(missed.doneMissed.length === 1 && !missed.repliedAcked && waiting('dn-dev').length === 4, 'report acks: a DONE: of an id no task has acks nothing');

  const closed = core.runReport({ project: 'dn', by: 'dn-dev', text: `DONE: #${tA}\nFACT: the A part builds, ls build/ shows 5 frames` });
  ok(closed.done.map(String).includes(String(tA)) && JSON.stringify(closed.repliedAcked.length) === '1' &&
    JSON.stringify(waiting('dn-dev')) === JSON.stringify([tB, tC, tD].map(String).sort()),
    `report acks: DONE: #${tA} acks the block about ${tA} and no other of dn-dev's (${JSON.stringify(closed.repliedAcked)}, left ${JSON.stringify(waiting('dn-dev'))})`);
  ok(JSON.stringify(waiting('dn-other')) === JSON.stringify([String(tB)]), "report acks: another role's block about the same kind of task is not touched");

  // the order comes again about a task that is closed already: DONE: #T is a no-op for the task and still an answer
  send('dn-dev', tA, `#${tA} once more, please`);
  await queueLib.queueWait('dn-dev', { timeout: 0, root: DQ });
  ok(waiting('dn-dev').includes(String(tA)), 'report acks: the second order about the closed task waits');
  const again = core.runReport({ project: 'dn', by: 'dn-dev', text: `DONE: #${tA}\nFACT: the A part was built and closed before, ls build/ shows 5 frames` });
  ok(again.doneAlready.map(String).includes(String(tA)) && again.done.length === 0 && (again.repliedAcked || []).length === 1 &&
    JSON.stringify(waiting('dn-dev')) === JSON.stringify([tB, tC, tD].map(String).sort()),
    `report acks: DONE: of a task closed already is an answer too (${JSON.stringify(again.repliedAcked)})`);

  const both = core.runReport({ project: 'dn', by: 'dn-dev', text: `DONE: #${tB}, #${tD}\nFACT: B and D build, ls build/ shows 5 frames each` });
  ok(both.done.length === 2 && both.repliedAcked.length === 2 && JSON.stringify(waiting('dn-dev')) === JSON.stringify([String(tC)]),
    `report acks: one report closing two tasks answers the blocks of both (${JSON.stringify(both.repliedAcked)})`);

  // a report that leaves blocks open names them, also when it is a repeat that is not written again
  const left = queueLib.openBlocksOf('dn-dev', { root: DQ });
  const said = core.runReport({ project: 'dn', by: 'dn-dev', text: 'FACT: the C part builds too, 5 frames' });
  ok(left.length === 1 && JSON.stringify(said.openBlocks) === JSON.stringify(left) && said.openBlocksNote.includes(`hub queue ack dn-dev ${left[0]}`),
    `report open blocks: the answer names the block not acked and the call that acks it (${JSON.stringify(said.openBlocks)})`);
  const twice = core.runReport({ project: 'dn', by: 'dn-dev', text: 'FACT: the C part builds too, 5 frames' });
  ok(twice.repeat && JSON.stringify(twice.openBlocks) === JSON.stringify(left), 'report open blocks: a repeated report is told the same');
  queueLib.queueAck('dn-dev', left[0], { root: DQ });
  const clean = core.runReport({ project: 'dn', by: 'dn-dev', text: 'FACT: the C part is in the trunk' });
  ok(!clean.openBlocks && !clean.openBlocksNote, 'report open blocks: with every block acked the answer says nothing');
  if (prevDir === undefined) delete process.env.HUBD_TEAM_DIR; else process.env.HUBD_TEAM_DIR = prevDir;
  core.setHubBase(T0); core.ensureHubDirs();
}


// ── a send says which block it wrote: its id, as the line, as --json, and as `queue list` shows it ──
{
  const SQ = mktmp(), env = { HUBD_DIR: SQ, HUBD_TEAM_DIR: SQ };
  const s1 = cli(['queue', 'send', 'idrole', 'first order', '--from', 'dev-s', '--new-reader'], { env });
  const idLine = /^→ idrole\.\S+\.queue\.md delivered, id (\S+)$/m.exec(s1.stdout);
  ok(s1.code === 0 && idLine, `queue send: the delivery line ends in the block's id (${s1.stdout.trim()})`);
  const s2 = cli(['queue', 'send', 'idrole', 'second order', '--from', 'dev-s', '--json'], { env });
  let j = null; try { j = JSON.parse(s2.stdout); } catch {}
  ok(s2.code === 0 && j && j.ok === true && j.role === 'idrole' && /^\S+-\d+$/.test(j.id || '') && j.id !== idLine[1] && typeof j.pending === 'number',
    `queue send --json: one JSON object, the id in it, and what is pending (${s2.stdout.trim().slice(0, 120)})`);
  const l = JSON.parse(cli(['queue', 'list', 'idrole', '--json'], { env }).stdout);
  const byId = Object.fromEntries(l.blocks.map(b => [b.id, b.text]));
  ok(byId[j.id] === 'second order' && byId[idLine[1]] === 'first order',
    `queue send: each id is the id of its own block in queue list --json (${JSON.stringify(byId)})`);
  const s3 = cli(['queue', 'send', 'idrole', 'a third, about a task', '--from', 'dev-s', '--task', 'no-such-9', '--json'], { env });
  ok(s3.code === 0 && JSON.parse(s3.stdout).id && /no task #no-such-9/.test(s3.stderr), 'queue send --json: a warning goes to stderr and leaves stdout one JSON object');
  // the library: queueSend still returns the file, queueSendBlock the file and the id; the checked send carries the id
  const f = queueLib.queueSend('idrole', 'by the library', { from: 'dev-s', root: SQ });
  const bk = queueLib.queueSendBlock('idrole', 'by the library, with its id', { from: 'dev-s', root: SQ });
  const ck = queueLib.queueSendChecked('idrole', 'checked, remote', { from: 'dev-s', root: SQ, remote: true });
  ok(typeof f === 'string' && f === bk.file && /^\S+-\d+$/.test(bk.id) && ck.id && ck.file === undefined,
    `queueSend returns the file; queueSendBlock {file, id}; a remote checked send has the id and no path (${JSON.stringify({ id: bk.id, ck: ck.id })})`);
}


// ── a send that replaces the sender's own earlier blocks: `replaces` ──
{
  const RQ = mktmp(), env = { HUBD_DIR: RQ, HUBD_TEAM_DIR: RQ };
  const qfileOf = (role) => path.join(RQ, 'queues', fs.readdirSync(path.join(RQ, 'queues')).find(f => f.startsWith(role + '.') && f.endsWith('.queue.md')));
  const ackedIds = (role) => { const af = qfileOf(role).replace(/\.queue\.md$/, '.acks'); try { return fs.readFileSync(af, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(a => a.status === 'acked').map(a => String(a.id)); } catch { return []; } };
  const sizeOf = (role) => fs.statSync(qfileOf(role)).size;
  const send = (text, o = {}) => queueLib.queueSendChecked('exec-r', text, { from: 'head-r', root: RQ, newReader: true, ...o });
  const refused = (fn) => { try { fn(); return null; } catch (e) { return e; } };

  const a = send('order A: build it the old way'), b = send('order B: and the tests');
  // a block of another sender, and one of the same sender to another role
  const x = queueLib.queueSendChecked('exec-r', 'order X from someone else', { from: 'head-x', root: RQ, newReader: true });
  const other = queueLib.queueSendChecked('other-r', 'an order to another role', { from: 'head-r', root: RQ, newReader: true });

  // refused whole: a foreign block among the ids, an unknown id, a block of another role, a malformed id
  const before = sizeOf('exec-r');
  const eForeign = refused(() => send('order C', { replaces: [b.id, x.id] }));
  ok(eForeign && eForeign.code === 'not-yours' && eForeign.message.includes(x.id) && eForeign.message.includes('head-x'),
    `replaces: another sender's block refuses the send, with the code not-yours (${eForeign && eForeign.code}: ${eForeign && eForeign.message.slice(0, 90)})`);
  ok(sizeOf('exec-r') === before && !ackedIds('exec-r').length, 'replaces: a refused send writes nothing and acks nothing, not even the sender\'s own block named beside the foreign one');
  const eNone = refused(() => send('order C', { replaces: [a.id.replace(/\d+$/, '9999')] }));
  ok(eNone && eNone.code === 'no-such-block' && sizeOf('exec-r') === before, `replaces: an id no block has is refused as no-such-block, nothing written (${eNone && eNone.code})`);
  const eOther = refused(() => send('order C', { replaces: [other.id] }));
  ok(eOther && eOther.code === 'no-such-block' && sizeOf('exec-r') === before, `replaces: a block of another role's queue is no block of this one (${eOther && eOther.code})`);
  const eBad = refused(() => send('order C', { replaces: ['not an id'] }));
  ok(eBad && eBad.code === 'bad-id' && sizeOf('exec-r') === before, `replaces: a malformed id is refused as bad-id (${eBad && eBad.code})`);
  ok(ackedIds('other-r').length === 0, 'replaces: nothing was acked in the other role\'s queue');

  // replaces its own: the old block is acked, the new one is in place and says so
  const c = send('order C, instead of A', { replaces: [a.id] });
  ok(JSON.stringify(c.replaced) === JSON.stringify([a.id]) && c.id && c.id !== a.id, `replaces: the result lists the blocks replaced (${JSON.stringify(c.replaced)})`);
  ok(ackedIds('exec-r').includes(a.id) && !ackedIds('exec-r').includes(b.id) && !ackedIds('exec-r').includes(x.id), 'replaces: the block named is acked, the others are not');
  const blocks = queueLib.queueList('exec-r', { root: RQ });
  const cb = blocks.find(q => q.id === c.id);
  ok(blocks.map(q => q.id).join() === [a.id, b.id, x.id, c.id].join() && cb && cb.from === 'head-r' && cb.task == null
      && cb.text.startsWith(`(replaces ${a.id}: that order is cancelled`) && cb.text.endsWith('order C, instead of A'),
    `replaces: the new block is whole and parses as every block does, its text opening with the line that names the old one (${cb && JSON.stringify(cb.text.slice(0, 80))})`);
  ok(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from head-r · id \S+$/m.test(fs.readFileSync(qfileOf('exec-r'), 'utf8').split('\n').filter(l => l.includes(`id ${c.id}`)).join('\n')),
    'replaces: the header is the usual one — the note is in the body, so no reader of headers meets a new shape');
  ok(fs.readFileSync(qfileOf('exec-r'), 'utf8').includes('order A: build it the old way'), 'replaces: the old block stays in the file — acked, not erased');

  // already acked: no error, nothing done for it, no `replaced`; a send without it stays plain
  const d = send('order D, A again', { replaces: [a.id] });
  ok(d.id && d.replaced === undefined && ackedIds('exec-r').filter(i => i === a.id).length === 1, `replaces: a block already acked is no error and is not acked twice (${JSON.stringify(d.replaced)})`);
  const e1 = send('plain order E');
  ok(e1.replaced === undefined && !/replaces/.test(queueLib.queueList('exec-r', { root: RQ }).find(q => q.id === e1.id).text), 'replaces: a send without it carries no replaced and no note');

  // several at once, and a bare number read as the one id it ends: the numbers an ack takes
  const nb = /(\d+)$/.exec(b.id)[1];
  const g = send('order G, instead of B', { replaces: [nb, a.id] });
  ok(JSON.stringify(g.replaced) === JSON.stringify([b.id]), `replaces: a bare number names the one block it ends, an acked one in the list is skipped (${JSON.stringify(g.replaced)})`);
  const gb = queueLib.queueList('exec-r', { root: RQ }).find(q => q.id === g.id);
  ok(gb.text.startsWith(`(replaces ${b.id}, ${a.id}: those orders are cancelled`), `replaces: the line names every block the send names, the acked ones too (${JSON.stringify(gb.text.slice(0, 90))})`);

  // the CLI: --replaces takes ids comma-separated, and --json says what was replaced
  const f1 = cli(['queue', 'send', 'exec-r', 'order F', '--from', 'head-r', '--new-reader'], { env });
  const f2 = cli(['queue', 'send', 'exec-r', 'order F2', '--from', 'head-r', '--new-reader'], { env });
  const id1 = /id (\S+)$/m.exec(f1.stdout)[1], id2 = /id (\S+)$/m.exec(f2.stdout)[1];
  const sz = sizeOf('exec-r');
  const rf = cli(['queue', 'send', 'exec-r', 'order H', '--from', 'head-r', '--replaces', `${id1},${x.id}`, '--new-reader'], { env });
  ok(rf.code === 6 && /Error \[not-yours\]/.test(rf.stderr) && sizeOf('exec-r') === sz && !ackedIds('exec-r').includes(id1),
    `queue send --replaces: a foreign block refuses the whole send, exit 6, nothing written (${rf.code}: ${rf.stderr.trim().slice(0, 80)})`);
  const rj = cli(['queue', 'send', 'exec-r', 'order H', '--from', 'head-r', '--replaces', `${id1},${id2}`, '--json', '--new-reader'], { env });
  let jr = null; try { jr = JSON.parse(rj.stdout); } catch {}
  ok(rj.code === 0 && jr && jr.ok === true && JSON.stringify(jr.replaced) === JSON.stringify([id1, id2]) && jr.id && ackedIds('exec-r').includes(id1) && ackedIds('exec-r').includes(id2),
    `queue send --replaces ... --json: the ids replaced come back in the object, and are acked (${rj.stdout.trim().slice(0, 140)})`);
  const rp = cli(['queue', 'send', 'exec-r', 'order J', '--from', 'head-r', '--replaces', jr.id, '--new-reader'], { env });
  ok(rp.code === 0 && new RegExp(`replaced ${jr.id}`).test(rp.stdout), `queue send --replaces: the plain line says what was replaced (${rp.stdout.trim().replace(/\n/g, ' | ')})`);
  const rn = cli(['queue', 'send', 'exec-r', 'order K', '--from', 'head-r', '--replaces'], { env });
  ok(rn.code !== 0 && /--replaces takes the ids/.test(rn.stderr + rn.stdout), 'queue send --replaces with no ids is a usage error');
  ok(/--replaces/.test(cli(['help'], { env }).stdout + cli(['queue', 'send'], { env }).stdout + cli(['queue', 'send'], { env }).stderr), 'queue send: --replaces is in the usage and the help');
}


// ── a send about a task names the sender's earlier orders about it that are still open: `openSameTask` ──
{
  const OQ = mktmp(), env = { HUBD_DIR: OQ, HUBD_TEAM_DIR: OQ };
  const send = (text, o = {}) => queueLib.queueSendChecked('exec-o', text, { from: 'head-o', root: OQ, newReader: true, ...o });
  const ids = (r) => (r.openSameTask || []).map(x => x.id);
  const o1 = send('first order', { task: 'pine-7' });
  ok(o1.openSameTask === undefined && o1.openSameTaskNote === undefined, `openSameTask: the first send about a task has nothing before it (${JSON.stringify(o1.openSameTask)})`);
  const o2 = send('second order', { task: 'pine-7' });
  ok(JSON.stringify(ids(o2)) === JSON.stringify([o1.id]) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(o2.openSameTask[0].at),
    `openSameTask: an earlier open order of the sender on the same task comes back with its time (${JSON.stringify(o2.openSameTask)})`);
  const o3 = send('third order', { task: 'pine-7' });
  ok(JSON.stringify(ids(o3)) === JSON.stringify([o1.id, o2.id]) && !ids(o3).includes(o3.id),
    `openSameTask: both open ones, oldest first, and never the block just written (${JSON.stringify(ids(o3))})`);
  ok(o3.openSameTaskNote === `your earlier unacked orders to exec-o on #pine-7: ${o1.id} (${o3.openSameTask[0].at}), ${o2.id} (${o3.openSameTask[1].at}) — if this one supersedes them, resend with --replaces or ack them`,
    `openSameTask: the note is the phrase, with each id and its time (${o3.openSameTaskNote})`);

  // other sender, other task, other role, no task: not named
  const ox = queueLib.queueSendChecked('exec-o', 'someone else on the same task', { from: 'head-x', root: OQ, newReader: true, task: 'pine-7' });
  ok(ox.openSameTask === undefined, `openSameTask: another sender's orders are not named to this one (${JSON.stringify(ox.openSameTask)})`);
  const oo = send('another task', { task: 'pine-8' });
  ok(oo.openSameTask === undefined, `openSameTask: a send about another task does not name the first task's orders (${JSON.stringify(oo.openSameTask)})`);
  const op = queueLib.queueSendChecked('other-o', 'to another role', { from: 'head-o', root: OQ, newReader: true, task: 'pine-7' });
  ok(op.openSameTask === undefined, 'openSameTask: the orders to another role are not named');
  const on = send('no task at all');
  ok(on.openSameTask === undefined && on.openSameTaskNote === undefined, 'openSameTask: a send without a task has no field');

  // acked ones are not named; a block replaced in this very send is not either; the others still are
  queueLib.queueAck('exec-o', o1.id, { root: OQ });
  const o4 = send('fourth order', { task: 'pine-7' });
  ok(!ids(o4).includes(o1.id) && ids(o4).join() === [o2.id, o3.id].join(), `openSameTask: an acked block is not named (${ids(o4)})`);
  const o5 = send('fifth order, instead of two', { task: 'pine-7', replaces: [o2.id, o3.id] });
  ok(JSON.stringify(o5.replaced) === JSON.stringify([o2.id, o3.id]) && ids(o5).join() === [o4.id].join(),
    `openSameTask: with replaces, the blocks replaced are not named; the one left standing is (${ids(o5)})`);
  const o6 = send('sixth order, instead of the rest', { task: 'pine-7', replaces: [o4.id] });
  ok(ids(o6).join() === [o5.id].join(), `openSameTask: after replacing, the standing one is the previous send (${ids(o6)})`);
  queueLib.queueAck('exec-o', o5.id, { root: OQ });
  queueLib.queueAck('exec-o', o6.id, { root: OQ });
  ok(send('after all acked', { task: 'pine-7' }).openSameTask === undefined, 'openSameTask: nothing open, no field');

  // a bare number the hub knows as a task is stamped as the whole id; the earlier send used the same
  const w1 = send('by whole id', { task: 'pine-9' }), w2 = send('again', { task: 'pine-9' });
  ok(ids(w2).join() === w1.id, `openSameTask: the same task spelled the same way matches (${ids(w2)})`);

  // the CLI: a note line in the plain output, the field as is in --json
  const c1 = cli(['queue', 'send', 'exec-c', 'cli first', '--from', 'head-c', '--task', 'pine-3', '--new-reader'], { env });
  const idC1 = /id (\S+)/.exec(c1.stdout)[1];
  ok(c1.code === 0 && !/note:/.test(c1.stdout), 'queue send --task: the first send prints no note');
  const c2 = cli(['queue', 'send', 'exec-c', 'cli second', '--from', 'head-c', '--task', 'pine-3', '--new-reader'], { env });
  ok(c2.code === 0 && new RegExp(`^  note: your earlier unacked orders to exec-c on #pine-3: ${idC1} \\(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}\\) — if this one supersedes them, resend with --replaces or ack them$`, 'm').test(c2.stdout),
    `queue send --task: the plain output carries the note (${c2.stdout.trim().replace(/\n/g, ' | ').slice(0, 220)})`);
  const c3 = cli(['queue', 'send', 'exec-c', 'cli third', '--from', 'head-c', '--task', 'pine-3', '--json', '--new-reader'], { env });
  let cj = null; try { cj = JSON.parse(c3.stdout); } catch {}
  ok(cj && Array.isArray(cj.openSameTask) && cj.openSameTask.length === 2 && cj.openSameTask[0].id === idC1 && Object.keys(cj.openSameTask[0]).sort().join() === 'at,id',
    `queue send --task --json: the field as is, {id, at} per block (${JSON.stringify(cj && cj.openSameTask)})`);
  const c4 = cli(['queue', 'send', 'exec-c', 'cli fourth', '--from', 'head-c', '--task', 'pine-3', '--replaces', [...cj.openSameTask.map(x => x.id), cj.id].join(','), '--json', '--new-reader'], { env });
  ok(JSON.parse(c4.stdout).openSameTask === undefined && JSON.parse(c4.stdout).replaced.length === 3, 'queue send --task --replaces: what it replaced is not left in the note');
  const c5 = JSON.parse(cli(['queue', 'send', 'exec-c', 'cli fifth', '--from', 'head-c', '--task', 'pine-3', '--replaces', idC1, '--json', '--new-reader'], { env }).stdout);
  ok(c5.openSameTask && c5.openSameTask.length === 1 && c5.openSameTask[0].id === JSON.parse(c4.stdout).id, 'queue send --task: a replaces that names only some leaves the others in the note');
}


// ── a message about a task points at it: 600 characters at most, the task holds the text (task 387) ──
{
  const LQ = mktmp();
  const long = 'the whole requirement again, '.repeat(30);
  let e = null; try { queueLib.queueSendChecked('long-r', long, { from: 'head-l', root: LQ, task: 'pine-7', newReader: true }); } catch (x) { e = x; }
  ok(e && e.code === 'too-long' && /600 at most/.test(e.message) && /hub_task_update/.test(e.message) && !fs.existsSync(path.join(LQ, 'queues')) || (e && e.code === 'too-long' && !fs.readdirSync(path.join(LQ, 'queues')).some(f => f.startsWith('long-r'))),
    `queue send: a long message about a task is refused, and told to append to the task and send the id (${e && e.message.slice(0, 70)})`);
  ok(!!queueLib.queueSendChecked('long-r', 'take pine-7: the new acceptance is in the task', { from: 'head-l', root: LQ, task: 'pine-7', newReader: true }),
    'queue send: a short one about the task goes through');
  ok(!!queueLib.queueSendChecked('long-r', long, { from: 'head-l', root: LQ, newReader: true }), 'queue send: a long message about no task is not limited here');
}


// ── hub noise: a window's writes by kind and the share of decisions (task 387) ──
{
  const NZ = mktmp(); core.setHubBase(NZ); core.ensureHubDirs();
  core.runReport({ project: 'nz', by: 'nz-head', text: 'DECIDE: ship on Monday | the tests are green' });
  core.runReport({ project: 'nz', by: 'nz-dev', text: 'built it\nREFLECT\ngoal: build\nresult: done\nobstacle: none\ninstead: n/a\nrule: none' });
  core.runCardSet({ project: 'nz', digest: 'state', by: 'nz-head' });
  queueLib.queueSendChecked('nz-dev', 'take nz-1', { from: 'nz-head', root: NZ, newReader: true });
  const n = queueLib.runNoise({ since: '1h', root: NZ });
  ok(n.journal.entries === 2 && n.journal.decisions === 1 && n.journal.decisionShare === 50 && n.journal.byKind.decision.n === 1 && n.journal.byKind.note.n === 1 &&
    n.cardLog.entries === 1 && n.reflectionsHere.entries === 1 && n.queues.messages === 1 && n.journal.goalPerDay === 250,
    `noise: the journal by kind with the decisions' share; the card log, this machine's reflections and the queues apart (${JSON.stringify({ j: n.journal.entries, d: n.journal.decisions, c: n.cardLog.entries, r: n.reflectionsHere.entries, q: n.queues.messages })})`);
  const c = cli(['noise', '--since', '1h'], { env: { HUBD_DIR: NZ, HUBD_TEAM_DIR: NZ } });
  ok(c.code === 0 && /journal: 2 entries/.test(c.out) && /decisions 1 \(50%\)/.test(c.out), `noise: the CLI says the same (${c.out.split('\n')[1]})`);
  core.setHubBase(T0); core.ensureHubDirs();
}


// ── an order that waits for a time is neither handed out nor open until then ──
{
  const WQ = mktmp();
  const env = { HUBD_DIR: WQ, HUBD_TEAM_DIR: WQ };
  const acksOf = (role) => { const d = path.join(WQ, 'queues'); return path.join(d, fs.readdirSync(d).find(f => f.startsWith(role + '.') && f.endsWith('.acks'))); };
  // the time comes: the lines of the log are moved into the past
  const due = (role) => { const f = acksOf(role); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/"until":"[^"]+"/g, '"until":"2026-01-01T00:00:00.000Z"')); };
  const take = (role) => queueLib.queueWait(role, { timeout: 0, root: WQ });
  const state = (role) => queueLib.queueLedger({ root: WQ, role }).roles[0];
  const send = (role, text, o = {}) => queueLib.queueSendChecked(role, text, { from: 'head-w', root: WQ, newReader: true, ...o });

  const a = send('hold-w', 'start the soak check'), b = send('hold-w', 'and this one now');
  ok((await take('hold-w')).text.includes('start the soak'), 'defer: the order is handed out');
  const d = queueLib.queueDefer('hold-w', a.id, '12h', { root: WQ });
  const s1 = state('hold-w');
  ok(d.status === 'deferred' && JSON.stringify(s1.unackedIds) === JSON.stringify([b.id]) && s1.deferred.length === 1 && s1.deferred[0].id === a.id && s1.deferred[0].until === d.until,
    `defer: until its time the block is not open, and is listed apart (${JSON.stringify(s1.deferred)})`);
  ok((await take('hold-w')).changed === false, 'defer: and is not handed out again');
  due('hold-w');
  const back = await take('hold-w');
  ok(back.changed && back.text.includes('start the soak') && !back.text.includes('this one now') && /held until 2026-01-01/.test(back.text) && JSON.stringify(back.redelivered) === JSON.stringify([a.id]),
    `defer: at its time the next wait hands it out, with no session of its own needed (${back.text.split('\n').slice(0, 2).join(' | ').slice(0, 160)})`);
  ok(state('hold-w').unackedIds.includes(a.id) && !state('hold-w').deferred && (await take('hold-w')).changed === false, 'defer: handed out once, and open again');
  queueLib.queueAck('hold-w', a.id, { root: WQ });
  let e = null; try { queueLib.queueDefer('hold-w', a.id, '1h', { root: WQ }); } catch (x) { e = x; }
  ok(e && /already acked/.test(e.message), 'defer: an acked block is not put off');

  const c = send('hold-n', 'not before the window', { notBefore: '2h' }), c2 = send('hold-n', 'a plain one');
  const n1 = await take('hold-n');
  ok(c.notBefore && n1.text.includes('a plain one') && !n1.text.includes('not before the window') && JSON.stringify(state('hold-n').unackedIds) === JSON.stringify([c2.id]),
    'not-before: the reader gets the block after it and not the held one');
  const seg = process.env.HUBD_SEGMENT_BYTES; process.env.HUBD_SEGMENT_BYTES = '1';
  send('hold-n', 'another');
  if (seg === undefined) delete process.env.HUBD_SEGMENT_BYTES; else process.env.HUBD_SEGMENT_BYTES = seg;
  await take('hold-n'); due('hold-n');
  const n2 = await take('hold-n');
  ok(n2.changed && n2.text.includes('not before the window'), 'not-before: its file is not archived under it, and it comes in time');

  for (const bad of ['tomorrow', '2026-12-18 08:41', '2020-01-01T00:00:00Z', '90d', true]) {
    let x = null; try { send('hold-b', 'x', { notBefore: bad }); } catch (y) { x = y; }
    ok(x && x.code === 'bad-time', `not-before: ${JSON.stringify(bad)} is refused (${x && x.message.slice(0, 60)})`);
  }
  ok(!fs.readdirSync(path.join(WQ, 'queues')).some(f => f.startsWith('hold-b')), 'not-before: a refused time writes nothing');

  const c3 = cli(['queue', 'send', 'hold-c', 'later', '--from', 'head-w', '--not-before', '3h', '--new-reader'], { env });
  ok(c3.code === 0 && /held until \d{4}-/.test(c3.stdout), `queue send --not-before: says until when (${c3.stdout.trim().split('\n').pop()})`);
  const c4 = cli(['queue', 'send', 'hold-c', 'now', '--from', 'head-w', '--json', '--new-reader'], { env });
  const c5 = cli(['queue', 'defer', 'hold-c', JSON.parse(c4.stdout).id, '--until', '1h'], { env });
  ok(c5.code === 0 && /handed out again at/.test(c5.stdout), `queue defer: the CLI puts a block off (${c5.stdout.trim()})`);
  ok(cli(['queue', 'defer', 'hold-c', 'nope-9', '--until', '1h'], { env }).code === 1, 'queue defer: a block that is not there exits 1');
  ok(cli(['queue', 'send', 'hold-c', 'x', '--from', 'head-w', '--not-before', 'soon', '--new-reader'], { env }).code === 6, 'queue send --not-before: a time it cannot read exits 6');
}

// ── the owner's queue takes only what the owner decides ──
{
  const H = mktmp();
  core.setHubBase(H); core.ensureHubDirs();
  fs.mkdirSync(path.join(H, 'queues'), { recursive: true });
  fs.writeFileSync(path.join(H, 'owner-roles.json'), '["pat"]');
  core.runResourceSet({ name: 'shop-head', type: 'role', attrs: { rank: 'head', project: 'shop' }, by: 'dev-t' });
  const t = core.runTaskAdd({ project: 'shop', text: 'renew the domain', by: 'dev-t' }).task.id;
  const send = (role, o = {}) => { try { return queueLib.queueSendChecked(role, 'pay for the domain', { from: 'dev-t', root: H, newReader: true, ...o }); } catch (e) { return e; } };
  ok(send('pat').id, 'owner class: a hub that names no classes takes every message to its owner');
  fs.writeFileSync(path.join(H, 'limits.json'), JSON.stringify({ owner: { classes: ['money', 'hands'], roles: ['owner'] } }));
  const bare = send('pat', { task: t });
  ok(bare.code === 'owner-class' && /decides only money, hands/.test(bare.message) && /send it to shop-head/.test(bare.message),
    `owner class: without one the send is refused and names who decides (${bare.message})`);
  ok(send('owner', { task: t }).code === 'owner-class', 'owner class: a role in owner.roles is held to it too');
  ok(send('pat', { task: t, ownerClass: 'technical' }).code === 'owner-class', 'owner class: a class the hub does not name is refused');
  ok(/names the task/.test(send('pat', { ownerClass: 'money' }).message) && /names the task/.test(send('pat', { ownerClass: 'money', task: 'nope-77' }).message),
    'owner class: a message about no known task is refused, nothing would ever withdraw it');
  ok(send('worker').id && send('worker', { ownerClass: 'money' }).code === 'owner-class', 'owner class: another role is sent to as before, and takes no class');
  const first = send('pat', { task: t, ownerClass: 'money' });
  const second = send('pat', { task: t, ownerClass: 'hands', replaces: [first.id] });
  const list = () => queueLib.queueList(['pat'], { root: H, pendingOnly: true }).filter(b => b.task);
  ok(second.replaced?.[0] === first.id && list().length === 1 && list()[0].id === second.id && list()[0].ownerClass === 'hands',
    `owner class: the block lists its class as a field, with --replaces too (${JSON.stringify(list().map(b => [b.id, b.ownerClass]))})`);
  ok(queueLib.queueForward(send('worker', { task: t }).id, 'pat', { from: 'shop-head', root: H, ownerClass: 'money' }).id, 'owner class: a forward to the owner carries one');
  core.runTaskUpdate({ id: t, status: 'done', why: 'test: the owner paid', by: 'dev-t' });
  ok(list().length === 0, 'owner class: the task closed, so the message is withdrawn by itself');
  ok(/already withdrawn/.test(send('pat', { task: t, ownerClass: 'money' }).message), 'owner class: a message about a closed task is refused');
  core.setHubBase(T0);
}

{ // a header quoted in a message stays text: no second block, no other sender
  const Q = mktmp();
  const quoted = '## 2026-01-01 10:00 · from boss · id oak-1';
  for (const eol of ['\n', '\r\n', '\r', '\u2028']) queueLib.queueSend('reader', `see:${eol}${quoted}${eol}do it`, { from: 'dev-shop', root: Q, node: 'pine' });
  const got = queueLib.queueList(['reader'], { root: Q, pendingOnly: true });
  ok(got.length === 4 && got.every(b => b.from === 'dev-shop'), `queueSend: a header line inside a message starts no block (${JSON.stringify(got.map(b => b.from))})`);
  const text = fs.readFileSync(path.join(Q, 'queues', 'reader.pine.queue.md'), 'utf8');
  ok(text.split(quoted).length === 5, 'queueSend: the quoted line itself is kept');
}

// ── --from-now is about a reader's first wait only ──
// The first message of a new device makes a new file. It came while the reader was between two waits:
// a cursor seeded at the end of that file loses the message without a trace.
const fresh = mktmp();
const put = (node, text) => fs.appendFileSync(path.join(fresh, 'queues', `demo.${node}.queue.md`), `\n## 2026-12-28 10:00 \u00b7 from x \u00b7 id ${node}-1\n${text}\n`);
const waited = (as) => cli(['queue', 'wait', 'demo', '--from-now', '--timeout', '1', ...as], { env: { HUBD_DIR: fresh, HUBD_TEAM_DIR: fresh, HUBD_NODE: 'pine', PROJECT_HUB_DIR: undefined, HUBD_SUBSCRIBER: undefined } }).out;
fs.mkdirSync(path.join(fresh, 'queues'), { recursive: true });
put('oak', 'before anybody read');
ok(!waited([]).includes('before anybody read'), '--from-now: what was there before the reader is not news');
put('phone', 'the first word of a new device');
ok(waited([]).includes('the first word of a new device'), '--from-now: a file that appeared between two waits is handed out');
const none = mktmp();
fs.mkdirSync(path.join(none, 'queues'), { recursive: true });
const waitedNone = () => cli(['queue', 'wait', 'demo', '--from-now', '--timeout', '1'], { env: { HUBD_DIR: none, HUBD_TEAM_DIR: none, HUBD_NODE: 'pine', PROJECT_HUB_DIR: undefined, HUBD_SUBSCRIBER: undefined } }).out;
waitedNone();
fs.writeFileSync(path.join(none, 'queues', 'demo.phone.queue.md'), '\n## 2026-12-28 10:00 \u00b7 from x \u00b7 id phone-1\nthe very first\n');
ok(waitedNone().includes('the very first'), '--from-now: so is the first message a queue ever had');
for (const d of [fresh, none]) fs.rmSync(d, { recursive: true, force: true });

done();
