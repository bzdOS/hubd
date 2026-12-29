// cli/queue.mjs — hub queue: send, wait, ack and the rest.
import fs from 'node:fs';
import path from 'node:path';
import { queueSendChecked, openBlocksOf } from '../queue/send.mjs';
import { queueWaitAll, queueWait, roleWork } from '../queue/wait.mjs';
import { assertRole, resolveQueueRoot, subscriberRoles } from '../queue/files.mjs';
import { queueLedger, queueList } from '../queue/inspect.mjs';
import { unreadLoad, unreadWhere } from '../queue/policy.mjs';
import { sinceToMs } from '../core/journal-read.mjs';
import { CONFLICT_RE } from '../core/cards-read.mjs';
import { readDir, readText, replaceFile } from '../base/fs.mjs';
import { queueForward } from '../queue/views.mjs';
import { queueAck, queueDefer } from '../queue/ack.mjs';
import { command } from './registry.mjs';
import { args, positionals, die, getFlag, getFlags, authorOrDie, done } from './args.mjs';

// the housekeeping verbs bring modules of their own, which the calls made all day long must not pay for
const { resolveQueueConflicts, runQueueGc, runQueueRepair, runQueueDedupe } = ['resolve', 'gc', 'repair', 'dedupe'].includes(args[1])
  ? { ...await import('../conflicts.mjs'), ...await import('../queue/gc.mjs') } : {};

/* A role's work queue as text: the tasks it should take, in order, each with what was said about
 * it. Offered = ready and not started by anyone; in progress = claimed, until the claim lapses. */
function printWork(role, r) {
  for (const k of r.skipped || []) console.log(`\n# held back: ${k.header.replace(/^## /, '')} — task ${k.tasks.map((t, i) => '#' + t + ' is ' + k.status[i]).join(', ')}`);
  const work = r.work || [];
  if (!work.length) { console.log(`\n# no ready tasks assigned to ${role}`); return; }
  for (const w of work) {
    console.log(`\n## task #${w.id} [${w.project}]${w.importance && w.importance !== 'normal' ? ' · ' + w.importance : ''}${w.deadline ? ' · due ' + w.deadline : ''} · ` +
      (w.claim ? `in progress: ${w.claim.agent} until ${w.claim.until}` : 'OFFERED — start with: hub claim --task ' + w.id + ' --agent ' + role + ' -t <min>'));
    console.log(w.text);
    for (const m of w.messages || []) console.log(`  > ${m.ts} from ${m.from}: ${String(m.text).replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  console.log(`\n# close a task only by its outcome (hub report DONE: <id>); cancelling it is closing it`);
}

command('queue', () => {
  const sub = args[1];
  if (sub === 'send') {
    const USAGE = 'Usage: hub queue send <role> "<text>" --from <who> [--task <id>] [--replaces <id>[,<id>...]] [--not-before <time>] [--urgent] [--class <owner class>] [--new-reader] [--json]\n' +
      '       hub queue send <role> --text "<text>" --from <who>     (text may start with "-")\n' +
      '       hub queue send <role> - --from <who> < file             (text from stdin)';
    let pos;
    try { pos = positionals(2, { values: ['--from', '--agent', '--task', '--text', '--replaces', '--not-before', '--class'], booleans: ['--new-reader', '--urgent', '--json'] }); } catch (e) { die(e.message + '\n' + USAGE); }
    const role = pos[0];
    const textFlag = getFlag('--text');
    let text = typeof textFlag === 'string' ? textFlag : pos[1];
    // A bare body that begins with "-" never gets here: positionals() has already refused it
    // as an unknown flag, which is what it is far more often than a message. --text and
    // stdin carry the real ones.
    if (typeof textFlag !== 'string' && text === '-') { try { text = fs.readFileSync(0, 'utf8'); } catch { text = ''; } }
    if (pos.length > 2) die(`unexpected extra argument ${JSON.stringify(pos[2].slice(0, 40))} — quote the whole text as one argument.\n${USAGE}`);
    if (!role || role.startsWith('-') || !text || !text.trim()) die(USAGE);
    // The sender is an author like any other write's (was `--from || 'unknown'`, the
    // one durable channel that skipped the rule) — flag, or the HUBD_AGENT floor.
    // --task ties the message to what it is ABOUT, so the reply is not orphaned from the
    // work. A ref that matches no task is flagged now, not discovered days later.
    const taskRef = getFlag('--task');
    // --agent is what every other write calls its author; senders reached for it and lost
    // their body to it. Accept it as the same thing.
    const fromFlag = typeof getFlag('--agent') === 'string' && typeof getFlag('--from') !== 'string' ? '--agent' : '--from';
    // --replaces: the ids of the sender's own earlier blocks to this role that this one cancels
    const replaces = getFlags('--replaces');
    if (args.includes('--replaces') && !replaces.length) die(`--replaces takes the ids of your earlier blocks, comma-separated: --replaces pine-4,pine-5\n${USAGE}`);
    let sent;
    try { sent = queueSendChecked(role, text, { from: authorOrDie(fromFlag), task: typeof taskRef === 'string' ? taskRef : undefined, newReader: args.includes('--new-reader'), urgent: args.includes('--urgent'), replaces: replaces.length ? replaces : undefined, notBefore: args.includes('--not-before') ? getFlag('--not-before') : undefined, ownerClass: getFlag('--class') }); }
    catch (e) {
      // A full queue exits 4, apart from every other failure: the message is fine, its reader is not.
      if (e.code === 'queue-full') { console.error('Error [queue-full]: ' + e.message); done(4); return; }
      if (e.code === 'no-reader') { console.error('Error [no-reader]: ' + e.message); done(5); return; }
      // the owner's queue takes only what the owner decides (limits.json, owner.classes)
      if (e.code === 'owner-class') { console.error('Error [owner-class]: ' + e.message); done(7); return; }
      // --replaces named a block that is not the sender's to replace: refused whole, nothing sent
      if (['not-yours', 'no-such-block', 'bad-id', 'ambiguous', 'bad-time'].includes(e.code)) { console.error(`Error [${e.code}]: ` + e.message); done(6); return; }
      throw e;
    }
    if (sent.taskKnown === false) console.error(`  warning: no task #${taskRef} in this hub — the reference was still recorded, check the id`);
    // --json: the whole result as one object, `id` the block's id (what `hub queue list` shows, what an ack names)
    if (args.includes('--json')) { console.log(JSON.stringify({ ok: true, role, ...sent })); done(0); return; }
    console.log(`→ ${path.basename(sent.file)} delivered, id ${sent.id}` + (typeof taskRef === 'string' ? `  (about task #${sent.task}${sent.taskAsGiven ? ', given as ' + sent.taskAsGiven : ''})` : ''));
    if (sent.urgent) console.log('  urgent: repeated to its reader on every call until acked');
    if (sent.answers) console.log(`  answers ${sent.answers.join(', ')}`);
    if (sent.notBefore) console.log(`  held until ${sent.notBefore}: not handed out before`);
    if (sent.replaced) console.log(`  replaced ${sent.replaced.join(', ')}: acked`);
    for (const f of sent.replaceFailed || []) console.error(`  warning: could not ack ${f.id}: ${f.error}`);
    if (sent.openSameTaskNote) console.log('  note: ' + sent.openSameTaskNote);
    if (sent.ackNote) console.log('  note: ' + sent.ackNote);
    done(0);
  } else if (sub === 'wait') {
    const role = args[2];
    // A flag must not be consumed as the role. `hub queue wait --timeout 5`
    // otherwise waits on a queue literally named "--timeout" -- which exists as
    // soon as it is asked for, so it blocks forever and looks like a quiet queue
    // rather than a mistake.
    if (!role || role.startsWith('-')) die('Usage: hub queue wait <role|*> [--timeout <N>] [--as <subscriber>] [--from-now] [--tasks] [--holder <p-pid[-start]>] [--json]');
    const holder = getFlag('--holder');
    // a holder that cannot be checked would never count as gone, so a mistyped one is refused
    if (holder !== null && !(typeof holder === 'string' && /^p-\d+(-.+)?$/.test(holder))) die('--holder is p-<pid> or p-<pid>-<start time>: the process the handed-out blocks belong to');
    if (holder !== null && role === '*') die('--holder does not apply to the wait on every queue');
    const json = args.includes('--json');
    const timeoutRaw = getFlag('--timeout');
    const timeout = timeoutRaw ? parseInt(String(timeoutRaw), 10) : 540;
    const subscriber = getFlag('--as') || undefined;
    const fromNow = args.includes('--from-now');
    if (role === '*') {
      // Subscribe to every role's queue at once — a supervisory tap, own
      // offset namespace, never steals a message from a role's own consumer.
      queueWaitAll({ timeout }).then(result => {
        if (json) { console.log(JSON.stringify(result)); done(result.changed ? 0 : 2); }
        if (result.changed) {
          for (const e of result.events) console.log(`## from queue ${e.role}${e.node ? '.' + e.node : ''}\n${e.text}`);
          done(0);
        } else {
          console.log('NO_CHANGES');
          done(2);
        }
      }).catch(e => die(e.message));
    } else {
      // --as gives this caller its own cursor namespace, but only for a role
      // declared in subscriber-roles.json: fan-out has to be a property of the
      // ROLE, or any long-lived caller would silently turn a work queue into a
      // broadcast and two workers would both do the same task. Without it the
      // cursor stays shared per node, which is what a competing-worker queue
      // needs. This flag existed in the library from the start and had no way in
      // from the command line -- so the environment notice that says "declare the
      // role and every waiter gets its own cursor" could not actually be acted on
      // by anyone using the CLI, which is every supervisor and every monitor.
      queueWait(role, { timeout, subscriber, fromNow, work: args.includes('--tasks'), holder }).then(async result => {
        if (json) { console.log(JSON.stringify(result)); done(result.changed ? 0 : 2); }
        if (result.changed) {
          if (result.text) console.log(result.text);
          if (result.tasks) console.log(`\n# about task(s): ${result.tasks.map(t => '#' + t).join(' ')} — report against them (DONE:/NOTE:) so the task carries the outcome`);
          if (result.work) printWork(role, result);
          done(0);
        } else {
          console.log('NO_CHANGES');
          if (result.duty) console.log(`\n# on duty: ${result.duty.total} thing(s) move for nobody; take these, then ask again (hub duty)\n\n${(await import('../duty.mjs')).dutyRows(result.duty.rows)}`);
          done(2);
        }
      }).catch(e => die(e.message));
    }
  } else if (sub === 'monitor') {
    // `wait` answers "is there something right now, within N seconds"; a
    // supervisor needs "wake me when there is", which is a different question.
    // Looping `wait` from a shell script is how that was done before, and it
    // belonged here instead: the caller of a monitor is usually a process
    // supervisor or an agent runtime that treats EXIT as the signal, so a
    // timeout must not look like an event. This exits 0 only when there is real
    // content, and keeps waiting otherwise.
    const role = args[2];
    if (!role || role.startsWith('-')) die('Usage: hub queue monitor <role|*> [--timeout <N>] [--once] [--as <subscriber>] [--from-now]');
    const timeoutRaw = getFlag('--timeout');
    const timeout = timeoutRaw ? parseInt(String(timeoutRaw), 10) : 540;
    const once = args.includes('--once');
    const subscriber = getFlag('--as') || undefined;
    const fromNow = args.includes('--from-now');
    const waiter = role === '*'
      ? () => queueWaitAll({ timeout })
      : () => queueWait(role, { timeout, subscriber, fromNow });
    const render = (result) => {
      if (role === '*') {
        for (const e of result.events) console.log(`## from queue ${e.role}${e.node ? '.' + e.node : ''}\n${e.text}`);
      } else {
        console.log(result.text);
        if (result.tasks) console.log(`\n# about task(s): ${result.tasks.map(t => '#' + t).join(' ')} — report against them (DONE:/NOTE:) so the task carries the outcome`);
      }
    };
    const loop = () => waiter().then(result => {
      if (result.changed) { render(result); done(0); return; }
      if (once) { console.log('NO_CHANGES'); done(2); return; }
      loop();
    }).catch(e => die(e.message));
    loop();
  } else if (sub === 'work') {
    // The work view without waiting on anything: what a supervisor reads to tell "idle with work
    // offered" from "nothing to do" in one call.
    const role = args[2];
    if (!role || role.startsWith('-')) die('Usage: hub queue work <role> [--json]');
    let work; try { assertRole(role); work = roleWork(role); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify({ role, work, offered: work.filter(w => !w.claim).map(w => w.id) })); done(0); }
    printWork(role, { work });
    done(0);
  } else if (sub === 'status') {
    const role = args[2] && !args[2].startsWith('-') ? args[2] : undefined;
    const { roles } = queueLedger({ root: resolveQueueRoot(), role });
    if (!roles.length) { console.log(role ? `No queue files for role ${role}` : 'No queue files yet'); done(0); }
    if (args.includes('--json')) { console.log(JSON.stringify({ roles })); done(0); }
    for (const r of roles) {
      const tag = (r.isButton ? ' 🔘' : '') + (r.fanout ? ' (broadcast)' : '');
      console.log(`${r.role}${tag}: ${r.total} message(s) — ` + (r.fanout
        ? 'delivered PER READER; a broadcast role has no shared position'
        : `${r.delivered} delivered, ${r.pending} pending${r.ackedUnread ? `, ${r.ackedUnread} acked before delivery` : ''}`));
      // read is handled (task 387): what waits is `pending`; acks, where a runner sends them, are counted apart
      if (!r.fanout && r.delivered) console.log(`  read: ${r.delivered} (a block read counts as handled; one whose reader's session ended mid-turn goes to the next reader)${r.acked ? `; acked: ${r.acked}` : ''}`);
      // Read positions are mesh-wide: this node's cursor or any node's read mark, whichever is further.
      const readAt = (f) => f.readTo === null ? '   nobody has read this file — no cursor here, no read mark from any node'
        : `   read to ${f.readTo}/${f.bytes}B ` + (f.readBy ? `on ${f.readBy}${f.readAt ? ' at ' + f.readAt : ''}` : 'here') +
          (f.readBy && f.cursor !== null && f.cursor < f.readTo ? ` (this node's cursor: ${f.cursor}B)` : '');
      for (const f of r.files) {
        console.log(`    ${f.node || '(legacy, no node)'}: ${f.total} total` +
          (r.fanout ? '' : `, ${f.delivered} delivered, ${f.pending} pending${f.ackedUnread ? `, ${f.ackedUnread} acked before delivery` : ''}` + readAt(f)));
      }
      // A broadcast role has no shared position, but a send to it is still refused on one count:
      // what lies past every reader. Said here, so the refusal and this view tell one story.
      if (r.fanout) {
        let u = null; try { u = unreadLoad(r.role, { root: resolveQueueRoot() }); } catch {}
        if (u && u.msgs) console.log(`  unread past every reader (what a send is refused on): ${u.msgs} message(s), ${u.bytes} bytes — ${unreadWhere(u, 4)}`);
      }
      for (const rd of r.readers)
        console.log(`    reader ${rd.subscriber}${rd.on.length ? ' (on ' + rd.on.join(', ') + ')' : ''}: ${rd.delivered} delivered` +
          (rd.behind ? `, ${rd.behind} behind` : ''));
    }
    done(0);
  } else if (sub === 'list') {
    // Looking without reading: blocks as data, and nothing written, so a view or a check can run
    // as often as it likes beside the reader that does consume the role (lib/queue.mjs, queueList).
    const usage = 'Usage: hub queue list <role>... [--pending] [--since 3h|<time>] [--as <subscriber>] [-n <N>] [--json]';
    let roles; try { roles = positionals(2, { values: ['--since', '--as', '-n'], booleans: ['--pending', '--json'] }); } catch (e) { die(e.message + '\n' + usage); }
    if (!roles.length) die(usage);
    const flag = (n) => { const v = getFlag(n); if (v === true) die(`${n} needs a value\n${usage}`); return v; };
    const since = flag('--since'), as = flag('--as'), nArg = flag('-n');
    let sinceMs = 0;
    if (since != null) { try { sinceMs = sinceToMs(since); } catch (e) { die(e.message); } }
    const last = nArg == null ? 0 : /^\d+$/.test(String(nArg)) && Number(nArg) > 0 ? Number(nArg) : die(`-n: "${nArg}" is not a count above 0`);
    let blocks;
    try { blocks = queueList(roles, { root: resolveQueueRoot(), sinceMs, pendingOnly: args.includes('--pending'), as: as || null, last }); }
    catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify({ roles, blocks })); done(0); }
    for (const b of blocks) {
      const where = `${b.role}${b.node ? '.' + b.node : ''}${b.files.length > 1 ? ` +${b.files.length - 1} copy` : ''}`;
      const state = b.supersededBy ? `replaced by ${b.supersededBy}` : b.closed ? 'task closed' : b.acked ? 'acked' : b.pending === true ? 'pending' : b.pending === false ? 'read' : 'per reader';
      console.log(`## ${b.ts} · from ${b.from}${b.id != null ? ' · id ' + b.id : ''}${b.task ? ' · task #' + b.task : ''}   [${where}, ${state}]\n${b.text}\n`);
    }
    const pend = blocks.filter(b => b.pending === true && !b.supersededBy && !b.closed).length;
    console.log(`${blocks.length} block(s)${blocks.some(b => b.pending !== null) ? `, ${pend} pending` : ''}; listed, not read: no cursor or mark moved.`);
    // "--pending: 0 blocks" for a broadcast role read as "nothing waits" while a send to it was
    // refused as full: pending is per reader there, and without --as no block is anybody's.
    if (args.includes('--pending') && !as) {
      let fan = []; try { fan = roles.filter(rl => subscriberRoles(resolveQueueRoot()).includes(rl)); } catch {}
      for (const rl of fan) {
        let u = null; try { u = unreadLoad(rl, { root: resolveQueueRoot() }); } catch {}
        console.log(`note: ${rl} is a broadcast role, so a block is pending only for a reader: name one with --as <subscriber>. ` +
          (u && u.msgs ? `Past every reader: ${u.msgs} message(s) — ${unreadWhere(u, 4)}.` : 'Past every reader: none.'));
      }
    }
    done(0);
  } else if (sub === 'resolve') {
    /* Queue files are append-only by contract but have no union merge, so two sides that both
     * appended really do conflict — one node came back after two days with five queue files
     * conflicted at once. Ours, then theirs-unique appended at the END: nothing is inserted
     * before existing content, so every byte cursor in the hub stays valid, including the ones on
     * other nodes this one cannot see. Strict time order is what that costs, and it costs nothing:
     * a reader walks forward from its cursor and every block carries its own timestamp. */
    const qdir = path.join(resolveQueueRoot(), 'queues');
    const named = args.slice(2).filter(a => !a.startsWith('-'));
    const files = (named.length ? named.map(n => (n.includes('/') ? path.resolve(n) : path.join(qdir, n)))
      : readDir(qdir).filter(f => f.endsWith('.queue.md')).map(f => path.join(qdir, f)));
    let touched = 0, left = 0;
    for (const f of files) {
      const text = readText(f);
      if (text === null) continue;
      if (!CONFLICT_RE.test(text)) continue;
      const r = resolveQueueConflicts(text);
      if (r.malformed) {
        left++;
        console.log('  ' + path.basename(f) + ': ' + r.malformed + ' malformed hunk(s) left alone — look by hand');
      }
      if (!r.hunks) continue;
      replaceFile(f, r.text);
      touched++;
      console.log('  ' + path.basename(f) + ': ' + r.hunks + ' hunk(s), ' + r.carried +
        ' block(s) carried over from the other side');
    }
    console.log(touched ? 'Rewrote ' + touched + ' queue file(s). Review, then commit.' : 'No conflicted queue files.');
    done(left ? 1 : 0);
  } else if (sub === 'gc') {
    const days = parseInt(String(getFlag('--days') || '30'), 10);
    const apply = args.includes('--apply');
    const r = runQueueGc({ root: resolveQueueRoot(), days, apply });
    for (const g of r.ghosts) {
      console.log(`  ${g.file}  ${g.messages} msg, ${g.bytes}B, ${g.newest ? 'newest ' + g.newest : 'empty'}, ${g.ageDays}d, never read`);
    }
    for (const g of r.held) console.log(`  left: ${g.file}  ${g.why}`);
    for (const s of r.staleSubscribers) {
      console.log(`  reader ${s.tap ? '__watchall__/' : ''}${s.name}  last active ${s.lastActive || '?'} (${s.ageDays}d)`);
    }
    if (apply) {
      console.log(r.count
        ? `Archived ${r.moved.length}/${r.count} ghost queue(s) → ${r.archive}${r.failed.length ? '  (failed: ' + r.failed.join(', ') + ')' : ''}`
        : `Nothing to archive at --days ${days}`);
      if (r.staleSubscribers.length) console.log(`Archived ${r.subscribersArchived.length}/${r.staleSubscribers.length} idle reader namespace(s) → .qstate/_archive/` +
        (r.subscribersFailed.length ? '  (failed: ' + r.subscribersFailed.join(', ') + ')' : '') + ' — move one back to resume that reader where it stopped');
      done(0);
    }
    if (r.staleSubscribers.length) console.log(`${r.staleSubscribers.length} reader namespace(s) idle ${r.subscriberDays}d+ — --apply moves them to .qstate/_archive/ (never deleted).`);
    console.log(r.count
      ? `${r.count} ghost queue(s) older than ${days}d, ${r.live} live. Nothing moved — re-run with --apply to archive them into queues/archive/ (moved, never deleted).`
      : `No ghost queues older than ${days}d: every queue file has a cursor, a present agent, or is newer.`);
    // Say what the threshold is hiding — the honest denominator, not just the catch.
    if (r.neverRead > r.count) {
      console.log(`  note: ${r.neverRead} of ${r.total} queue file(s) have never been consumed at all — ${r.neverRead - r.count} of them newer than ${days}d and left alone. Lower the bar with --days <N> once you know they are dead.`);
    }
    done(0);
  } else if (sub === 'forward') {
    // a block for another role goes to it whole, not retold (lib/queue.mjs, queueForward)
    const usage = 'Usage: hub queue forward <block-id> <role> --from <who> [--note "<why>"] [--class <owner class>] [--new-reader]';
    let rest; try { rest = positionals(2, { values: ['--from', '--agent', '--note', '--class'], booleans: ['--new-reader'] }); } catch (e) { die(e.message + '\n' + usage); }
    if (rest.length < 2) die(usage);
    const fromFlag = typeof getFlag('--agent') === 'string' && typeof getFlag('--from') !== 'string' ? '--agent' : '--from';
    const note = getFlag('--note');
    let r;
    try { r = queueForward(rest[0], rest[1], { from: authorOrDie(fromFlag), note: typeof note === 'string' ? note : undefined, root: resolveQueueRoot(), newReader: args.includes('--new-reader'), ownerClass: getFlag('--class') }); }
    catch (e) {
      if (e.code === 'no-reader') { console.error('Error [no-reader]: ' + e.message); done(5); return; }
      if (e.code === 'owner-class') { console.error('Error [owner-class]: ' + e.message); done(7); return; }
      die('queue forward: ' + e.message);
    }
    console.log(`→ ${r.forwarded} from ${r.fromQueue}'s queue forwarded whole to ${rest[1]} (${path.basename(r.file)})`);
    done(0);
  } else if (sub === 'ack') {
    // The reader says it handled a block, not only read it. Without this verb read and done
    // look alike: the sender sees pending=0 and cannot tell a block that was handled from one
    // a session read and then died on. The library had queueAck from the start; the CLI did
    // not offer it, so a role loop had no way to ack a block.
    // Every id given is acked: a role loop acks the blocks of a turn in one call, and an id past
    // the first used to be dropped in silence, so the loop's own count said done and the queue did not.
    const rest = positionals(2, { booleans: ['--no-answer'] });
    if (rest.length < 2) {
      let open = []; try { open = rest.length ? openBlocksOf(rest[0]) : []; } catch {}
      die('Usage: hub queue ack <role> <block-id> [<block-id>...] [--no-answer]' + (open.length ? `\nopen blocks of ${rest[0]}: ${open.join(' ')}` : ''));
    }
    let failed = 0;
    for (const id of rest.slice(1)) {
      try {
        const r = queueAck(rest[0], id, { root: resolveQueueRoot(), noAnswer: args.includes('--no-answer'), by: process.env.HUBD_AGENT || null });
        if (r && r.ok === false) failed++;
        console.log(r && r.ok === false ? `  ack ${id}: ${r.reason || 'not acked'}` : `  ack ${id}: acked`);
        if (r && r.unanswered) console.log('    ' + r.unanswered);
      } catch (e) { failed++; console.log(`  ack ${id}: ${e && e.message ? e.message : e}`); }
    }
    done(failed ? 1 : 0);
  } else if (sub === 'defer') {
    // An order that must wait for a time goes back with that time, instead of staying open and being
    // handed out again at once.
    const DU = 'Usage: hub queue defer <role> <block-id> [<block-id>...] --until <2026-12-18T08:41:22Z | 90m | 12h | 2d>';
    let rest; try { rest = positionals(2, { values: ['--until'] }); } catch (e) { die(e.message + '\n' + DU); }
    const until = getFlag('--until');
    if (rest.length < 2 || typeof until !== 'string') die(DU);
    let failed = 0;
    for (const id of rest.slice(1)) {
      try { const r = queueDefer(rest[0], id, until, { root: resolveQueueRoot() }); console.log(`  defer ${r.id}: handed out again at ${r.until}`); }
      catch (e) { failed++; console.log(`  defer ${id}: ${e && e.message ? e.message : e}`); }
    }
    done(failed ? 1 : 0);
  } else if (sub === 'repair') {
    try { if (positionals(2, { booleans: ['--apply', '--json'] }).length) die('Usage: hub queue repair [--apply] [--json]'); } catch (e) { die(e.message); }
    const apply = args.includes('--apply');
    const r = runQueueRepair({ root: resolveQueueRoot(), apply });
    const left = r.stalls.length + r.waiters.filter(w => w.error).length + r.namespaces.filter(n => apply && !n.moved).length;
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(left ? 1 : 0); }
    for (const w of r.waiters) console.log(`  waiter ${w.marker}  pid ${w.pid} is gone${w.since ? ', waiting since ' + w.since : ''}` +
      (!apply ? '' : w.removed ? '  → removed' : w.settled ? '  → already cleared' : `  → not removed (${w.error})`));
    for (const n of r.namespaces) console.log(`  reader ${n.tap ? '__watchall__/' : ''}${n.name}  pid ${n.pid} is gone, nobody reads with this cursor again` +
      (!apply ? '' : n.moved ? '  → moved to .qstate/_archive/' : `  → not moved (${n.error})`));
    for (const u of r.unreadable) console.log(`  waiter ${u.marker}  names no pid: left alone`);
    for (const s of r.stalls) console.log(`  cursor ${s.file}  cannot be written here (${s.code}): its queue is not delivered. ` +
      'Fix the owner or mode of the file and its directory (a shared hub: chgrp -R <group> and chmod -R g+rwX over it).');
    const found = r.waiters.length + r.namespaces.length;
    if (!found && !r.stalls.length) console.log('Nothing to repair: no dead waiter, no reader namespace of a dead process, every cursor writable.');
    else if (found && !apply) console.log(`${r.waiters.length} dead waiter marker(s), ${r.namespaces.length} reader namespace(s) of a dead process. ` +
      'Nothing changed: --apply removes the markers and moves the namespaces to .qstate/_archive/. ' +
      'A dead marker holds no reader back (the next waiter clears it); this clears it for whatever else reads it.');
    done(left ? 1 : 0);
  } else if (sub === 'dedupe') {
    let role;
    try { [role] = positionals(2, { values: ['--min'], booleans: ['--apply', '--json'] }); } catch (e) { die(e.message); }
    if (!role) die('Usage: hub queue dedupe <role> [--min 5] [--apply] [--json]');
    const minArg = getFlag('--min');
    const min = minArg == null ? undefined : /^\d+$/.test(String(minArg)) ? Number(minArg) : NaN;
    const apply = args.includes('--apply');
    let r; try { r = runQueueDedupe(role, { root: resolveQueueRoot(), min, apply }); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    if (!r.files.length) { console.log(`No queue files for role ${role}`); done(0); }
    for (const f of r.files) {
      console.log(`  ${f.file}: ${f.blocks} block(s), ${f.unique} unique, ${f.floods} flood group(s) (${f.repeats} repeats)`);
      for (const t of f.top) console.log(`      x${String(t.count).padEnd(5)} ${t.head.slice(0, 60)}  "${t.text}"`);
      if (!f.floods) { console.log('      -> no flood, left alone'); continue; }
      const kept = `keeps the newest of each${f.anchored ? ` and ${f.anchored} a reader's watermark stands on` : ''}`;
      if (f.held) console.log(`      -> left: ${f.held}`);
      else if (!apply) console.log(`      -> would drop ${f.drop} block(s), ${kept}`);
      else if (f.skipped) console.log(`      -> not folded: ${f.skipped}`);
      else console.log(`      -> dropped ${f.dropped} block(s), ${f.bytesBefore}B -> ${f.bytesAfter}B, ${kept}; the copies are in ${f.archive}` +
        (f.cursorsMoved ? `; ${f.cursorsMoved} cursor(s) here moved with their watermark` : ''));
    }
    if (!apply && r.files.some(f => f.drop && !f.held)) console.log(`Nothing changed: --apply folds every flood of ${r.min}+ copies.`);
    done(0);
  } else {
    die('queue subcommands: send, wait, monitor, work, status, list, resolve, ack, defer, gc, repair, dedupe');
  }
});
