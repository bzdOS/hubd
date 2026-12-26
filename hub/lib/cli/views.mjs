// cli/views.mjs — commands that show the state of the hub and check it: status, brief, board, recall, audit, sense.
import path from 'node:path';
import { parseTs, HUB } from '../base/env.mjs';
import { runStatus, runInbox } from '../core/views-read.mjs';
import { briefWithQueues, runNoise } from '../queue/views.mjs';
import { runWhereAmI } from '../core/views-session.mjs';
import { runSenseEvents, senseConf, checkBranch, runSenseVerdict, runSenseBrief, senseConfig, loadSenseState, escalationsPath } from '../sense.mjs';
import { runBoard } from '../board.mjs';
import { runRecall } from '../recall.mjs';
import { runLawRetire, runLaw, runPromote, runReflect, runRules, runOperatorGet } from '../core/rules-commands.mjs';
import { projectLaws, lawsLimit } from '../core/rules-read.mjs';
import { resolveQueueRoot } from '../queue/files.mjs';
import { queueSummaryForBrief } from '../queue/inspect.mjs';
import { runAudit } from '../core/audit-audit.mjs';
import { runLint } from '../core/audit-lint.mjs';
import { command } from './registry.mjs';
import { pad, done, getFlag, args, die, authorOrDie } from './args.mjs';
import { traced } from './trace.mjs';

function claimRemaining(c) {
  const ms = parseTs(c.since).getTime() + (c.ttlMin ?? 240) * 60000 - Date.now();
  if (ms <= 0) return 'expired';
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m left` : `${m}m left`;
}

function formatBrief(data, hours) {
  const today = new Date().toISOString().slice(0, 10);
  const overdueN = data.tasksOpen.filter(t => t.deadline && t.deadline < today).length;
  const lines = [`── HUB BRIEF · ${data.generated} ──────────────────`];
  lines.push(`TASKS (${data.tasksOpen.length} open${overdueN ? `, ${overdueN} overdue` : ''}):`);
  if (!data.tasksOpen.length) {
    lines.push('  no open tasks');
  } else {
    for (const t of data.tasksOpen) {
      const od = t.deadline && t.deadline < today;
      const mark = od ? '‼' : t.importance === 'high' ? '!' : ' ';
      const dl = t.deadline ? (od ? `  ⏰${t.deadline} OVERDUE` : `  ⏰${t.deadline}`) : '';
      const ass = t.assignee ? `  @${t.assignee}` : '';
      const tx = t.text || '';
      const txt = tx.length > 42 ? tx.slice(0, 40) + '…' : tx;
      lines.push(` ${mark} #${t.id} [${t.project || '?'}] ${txt}${dl}${ass}`);
    }
  }
  // nobody's work, said apart: in TASKS it sits among the rest and reads as someone's
  if (data.unowned && data.unowned.length) {
    lines.push(`NOBODY HOLDS (${data.unowned.length} high):`);
    for (const t of data.unowned) lines.push(`  #${t.id} [${t.project || '?'}] ${t.ageHours}h  ${(t.text || '').slice(0, 60)}${t.reason ? ` — ${t.assignee ? '@' + t.assignee + ' ' : ''}${t.reason}` : ''}`);
  }
  const n = data.nobodyCounts;
  if (n) lines.push(`NOBODY HOLDS: ${n.unowned} high (${n.noAssignee} with no assignee), ${n.deadlocks} deadlocked — the list: hub agenda`);
  if (data.offRoles) {
    lines.push(`ON ROLES SWITCHED OFF (${data.offRoles.reduce((s, r) => s + r.tasks, 0)} open):`);
    lines.push('  ' + data.offRoles.map(r => `${r.role} ${r.tasks} (${r.high} high)`).join(' · '));
  }
  if (data.deadlocks && data.deadlocks.length) {
    lines.push(`DEADLOCKED (${data.deadlocks.length}):`);
    for (const t of data.deadlocks) lines.push(`  #${t.id} [${t.project || '?'}]${t.assignee ? ' @' + t.assignee : ''} ${t.why}`);
  }
  lines.push(`JOURNAL (${hours}h):`);
  if (!data.journalRecent.length) {
    lines.push('  no entries');
  } else {
    for (const e of data.journalRecent) {
      lines.push(` ${(e.ts || '').slice(5, 16)} [${e.project || '?'}/${e.agent || '?'}] ${e.kind || 'note'}: ${(e.text || '').slice(0, 60)}`);
    }
  }
  lines.push('LOCKS:');
  if (!data.activeClaims.length) {
    lines.push('  no active locks');
  } else {
    for (const c of data.activeClaims) {
      lines.push(` [${c.project}] ${c.area} — ${c.agent}, ${claimRemaining(c)}`);
    }
  }
  if (data.staleCards.length) {
    lines.push('STALE CARDS: ' + data.staleCards.map(c => `${c.project} (${c.daysAgo}d)`).join(', '));
  }
  if (data.staleDigests && data.staleDigests.length) {
    lines.push('DIGEST BEHIND ITS JOURNAL: ' + data.staleDigests.map(c => `${c.project} (${c.daysBehind}d)`).join(', '));
  }
  if (data.queues && data.queues.length) {
    lines.push('QUEUES:');
    for (const q of data.queues) {
      const seen = q.lastSeen ? `agent last-seen ${q.lastSeen}` : 'no agent seen';
      const tag = q.isButton ? ' 🔘' : '';
      // A fanout role has no single pending count (per-reader cursors) — say so
      // instead of printing the shared cursor's phantom backlog.
      if (q.fanout) lines.push(`  broadcast ${q.role}${tag} (per-reader cursors) — ${seen}`);
      // "never consumed" is a different fact from "nobody home right now": messages sit in a
      // role no consumer has EVER opened, so this is not backlog to work off, it is a role to
      // staff or archive (hub queue gc).
      else lines.push(`  ${q.pending} queued for ${q.role}${tag}${q.oldestWaiting ? ` (oldest ${q.oldestWaiting})` : ''} — ${seen}${q.neverRead ? ', never consumed' : ''}`);
    }
    const ghosts = data.queues.filter(q => q.neverRead && q.pending > 0).length;
    if (ghosts) lines.push(`  (${ghosts} never-consumed role(s) — hub queue gc to see/archive them)`);
  }
  if (data.buttons && data.buttons.count > 0) {
    lines.push(`BUTTONS: ${data.buttons.count} waiting (oldest ${data.buttons.oldestDays}d) — ${data.buttons.items.map(b => b.role).join(', ')}`);
    // The count said how far behind; it never said what OF. One line each, oldest first.
    for (const b of (data.buttonItems || [])) {
      lines.push(`  ${String(b.ageDays).padStart(3)}d ${b.role} ← ${b.from}${b.task ? ' #' + b.task : ''}: ${b.subject}`);
    }
  }
  // A decision on the board that only the owner may move — a different wait from the queue above,
  // and the one that was actually rotting when this was written.
  const ow = data.ownerWaiting;
  if (ow && ow.count > 0) {
    lines.push(`OWNER'S OWN (${ow.count} open task(s) nobody else can move` +
      (ow.oldestDays != null ? `, oldest ${ow.oldestDays}d` : '') +
      (ow.overdue ? `, ${ow.overdue} past deadline` : '') + '):');
    for (const t of ow.items) {
      lines.push(`  ${t.ageDays == null ? '  ?' : String(t.ageDays).padStart(3)}d #${t.id} [${t.project || '?'}]` +
        (t.overdueDays != null ? ` ⏰+${t.overdueDays}d` : '') + ` ${t.text}`);
    }
  }
  // The audit, riding on a call somebody was going to make anyway (see runReview).
  const rv = data.review;
  if (rv && rv.findings && rv.findings.length) {
    lines.push(`RULES BROKEN (${rv.total} finding(s) in ${rv.kinds} kind(s); lint ${rv.lint}, audit ${rv.audit}):`);
    for (const f of rv.findings) {
      lines.push(`  [${f.severity}] ${f.id}${f.alsoLikeThis ? ` (+${f.alsoLikeThis} more like it)` : ''}: ${f.what}`);
      lines.push(`     rule: ${f.law}${f.lawSince ? ' (recorded ' + f.lawSince + ')' : f.lawDeclared ? '' : '  ← engine default; declare yours in rules.json → laws'}`);
    }
    if (rv.hint) lines.push('  ' + rv.hint);
    for (const n of rv.notes) lines.push('  note: ' + n);
  }
  return lines.join('\n');
}

command('status', () => {
  const data = runStatus();
  console.log(pad('slug', 26) + pad('synced', 22) + pad('open', 6) + 'digest');
  console.log('─'.repeat(90));
  for (const p of data.projects) {
    // The marker leads the digest instead of riding the `synced` column: that column is
    // padded to 22 and already truncates "<date> by <author>", so a suffix there would be
    // cut off exactly when it matters. A card 33 days behind its own journal otherwise
    // looks perfectly fresh in every column on screen.
    const lag = p.digestStale ? `⚠${p.digestStale.daysBehind}d behind · ` : '';
    console.log(pad(p.project, 26) + pad(p.synced, 22) + pad(p.openTasks, 6) + lag + (p.digest.split('\n')[0] || '').slice(0, 40));
  }
  done(0);
});

command('brief', () => {
  const hours = parseInt(getFlag('--hours') || getFlag('-h') || '48');
  console.log(formatBrief(briefWithQueues({ hours }), hours));
  done(0);
});

command('inbox', () => {
  const hours = parseInt(getFlag('--hours') || '72');
  const r = runInbox({ hours });
  if (r.empty) { console.log('inbox: clear — nothing needs a decision'); done(0); }
  const P = (title, rows, fmt) => { if (rows.length) { console.log(`\n## ${title} (${rows.length})`); for (const x of rows) console.log('  ' + fmt(x)); } };
  P('BLOCKED', r.blocked, x => `${x.ts} [${x.project}/${x.agent}] ${x.text}`);
  P('OVERDUE', r.overdue, x => `#${x.id} [${x.project}] due ${x.deadline}${x.assignee ? ' @' + x.assignee : ''} — ${x.text}`);
  P('UNASSIGNED', r.unassigned, x => `#${x.id} [${x.project}] ${x.importance || ''}${x.awaitingReview ? ' ⏸external review' : ''} — ${x.text}`);
  P('AWAITING EXTERNAL REVIEW', r.awaitingReview || [], x => `#${x.id} [${x.project}] waiting for ${x.waiting.join(', ')} — ${x.text}   (hub task get ${x.id})`);
  P('STALE CLAIMS', r.staleClaims, x => `${x.project}/${x.area} @${x.agent} since ${x.since} (ttl ${x.ttlMin}m, expired)`);
  done(0);
});

/* `hub whereami [cwd]` — state, not narrative: the first command after a context compaction, and
 * the one an editor's session-start hook runs. Everything hub_context returns, plus the git-side
 * inventory (subjects, diff stat, untracked with their first line, fresh mtimes) and the project's
 * own inventory script if the .hubd marker names one. Read-only, no network. */
command(['whereami', 'where'], () => {
  const target = args[1] && !args[1].startsWith('-') ? path.resolve(args[1]) : process.cwd();
  const af = getFlag('--agent');
  let w;
  try { w = runWhereAmI({ cwd: target, agent: typeof af === 'string' ? af : (process.env.HUBD_AGENT || undefined) }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(w, null, 1)); done(0); }
  const L = (s = '') => console.log(s);
  L(`project:  ${w.project || '(none)'}  via ${w.via}${w.guessed ? '  GUESSED' : ''}   root ${w.root}`);
  if (w.hint) L(`  hint:   ${w.hint}`);
  if (w.project) {
    L(`digest:   ${w.digestSetAt ? `set ${w.digestSetAt}${w.digestSetBy ? ' by ' + w.digestSetBy : ''} (${w.digestAgeDays}d ago)` : 'no set-stamp'}${w.digestStale ? `  STALE: journal moved on ${w.digestStale.daysBehind}d further` : ''}`);
    for (const l of String(w.digest || '(none)').split('\n')) L('  ' + l);
    L(`tasks:    ${w.openTasks.length} open` + (w.openTasks.length ? '' : ''));
    for (const t of w.openTasks.slice(0, 6)) L(`  #${t.id}${t.assignee ? ' @' + t.assignee : ''} ${String(t.text).slice(0, 100)}`);
    if (w.openTasks.length > 6) L(`  … ${w.openTasks.length - 6} more (hub task list -p ${w.project})`);
    if (w.laws.length) { L(`laws:     ${w.laws.length}, accepted by the project's head`); for (const l of w.laws) L(`  - ${l}`); }
    if (w.memory) L(`memory:   ${w.memory.notes} note(s)${w.memory.index ? ', index ' + w.memory.index : ' (no INDEX.md)'}   (hub recall "<word>" --project ${w.project} finds them)`);
    L(`claims:   ${w.activeClaims.length ? w.activeClaims.map(c => `${c.area} — ${c.agent} since ${c.since}`).join('; ') : 'none'}`);
    L(`here:     ${w.presenceHere.length ? w.presenceHere.map(p => `${p.agent}${p.status ? ' (' + p.status + ')' : ''} ${p.last_seen}`).join('; ') : 'nobody else heartbeating under this root'}`);
    if (w.claimsTouched && w.claimsTouched.touched.length) {
      L(`WARNING:  files changed in the last ${w.claimsTouched.minutes} min inside another agent's claim:`);
      for (const t of w.claimsTouched.touched) L(`  ${t.area} — ${t.agent}: ${t.files.join(', ')}${t.more ? ` +${t.more}` : ''}`);
    }
    L('journal:');
    for (const e of w.journalTail) L(`  ${e.ts} [${e.agent}] ${e.kind}: ${String(e.text).slice(0, 120)}${traced(e)}`);
    if (!w.journalTail.length) L('  (nothing yet — FACT:/DECIDE: at the moment of the finding, not at the end)');
    if (w.handoffs.length) {
      L('handoffs:');
      for (const h of w.handoffs) {
        const age = h.ageHours == null ? 'undated' : h.ageHours < 48 ? `${h.ageHours}h ago` : `${Math.floor(h.ageHours / 24)}d ago`;
        const [first, ...more] = String(h.text).split('\n');
        L(`  ${h.agent}${h.own ? ' (you)' : ''}, ${age}: ${h.own ? first : first.slice(0, 160)}`);
        if (h.own) for (const l of more) L(`    ${l}`);
        else if (more.length || h.cut || first.length > 160) L(`    … hub card show ${w.project} --section "Handoff ${h.agent}"`);
      }
    }
  }
  if (w.git) {
    L(`git:      ${w.git.branch}  ${w.git.dirty}`);
    for (const c of w.git.commits) L(`  ${c}`);
    if (w.git.dirtyFiles.length) { L('  modified:'); for (const f of w.git.dirtyFiles) L(`    ${f}`); }
    if (w.git.untracked.length) { L('  untracked (does it already exist?):'); for (const u of w.git.untracked) L(`    ${u.file}  ${u.firstLine}`); }
    if (w.git.recent.length) { L(`  changed in the last 30 min:`); for (const f of w.git.recent) L(`    ${f}`); }
  } else L('git:      not a git checkout');
  if (w.localInventory) {
    if (w.localInventory.missing) L(`inventory: ${w.localInventory.script} named in .hubd but not found`);
    else { L(`inventory (${w.localInventory.script}):`); for (const l of w.localInventory.output.split('\n')) L('  ' + l); if (w.localInventory.truncated) L('  … output truncated at 4 KB'); }
  }
  done(0);
});

/* `hub sense <head> [events|check|verdict|brief|status]` — a head's sensor (lib/sense.mjs).
 * The events contract is the one a loop already relies on: exit 0 and text = wake the head with
 * this text, 1 = no events, anything above 1 = the sensor failed. So this command never goes
 * through done(): an unknown flag there exits 1, which would read as "nothing happened". */
command('sense', () => {
  const head = args[1] && !args[1].startsWith('-') ? args[1] : null;
  const sub = args[2] && !args[2].startsWith('-') ? args[2] : 'events';
  const fail = (m) => { console.error('Error: ' + m); process.exit(3); };
  if (!head) fail('Usage: hub sense <head> [events | check <branch> | verdict <branch> accept|reject <text> | brief | status] [--json]');
  const bad = args.slice(1).filter(x => /^--?[A-Za-z]/.test(x) && x !== '--json');
  if (bad.length) fail('unknown flag ' + bad[0] + ' (hub sense takes only --json)');
  try {
    if (sub === 'events') {
      const r = runSenseEvents(head);
      if (args.includes('--json')) console.log(JSON.stringify(r)); else if (r.text) console.log(r.text);
      process.exit(r.code);
    }
    if (sub === 'check') {
      const br = args[3]; if (!br) fail('Usage: hub sense <head> check <branch>');
      const conf = senseConf(head); if (!conf) fail(`no head "${head}" in the role registry`);
      const [okv, txt] = checkBranch(conf, br);
      console.log(txt); process.exit(okv === false ? 1 : 0);
    }
    if (sub === 'verdict') {
      const [br, v, ...rest] = args.slice(3);
      if (!br || !v || !rest.length) fail('Usage: hub sense <head> verdict <branch> accept|reject "<text>"');
      const r = runSenseVerdict(head, br, v, rest.join(' '));
      console.log(r.text); process.exit(r.code);
    }
    if (sub === 'brief') { console.log(runSenseBrief(head)); process.exit(0); }
    if (sub === 'status') { console.log(JSON.stringify({ conf: senseConf(head), config: senseConfig(), state: loadSenseState(head), escalations: escalationsPath() }, null, 1)); process.exit(0); }
    fail('hub sense: events | check | verdict | brief | status');
  } catch (e) { fail(e.message); }
});

/* `hub board` — the tracks, and what waits for the owner, as text. Same data as the Tracks view of
 * `hub serve`; lists are cut at --limit rows each (default 8) and say how many they left out. */
command('board', () => {
  const proj = args[1] && !args[1].startsWith('-') ? args[1] : getFlag('-p');
  const daysF = getFlag('--days');
  const lim = parseInt(String(getFlag('--limit') || '8'), 10) || 8;
  const r = runBoard({ project: typeof proj === 'string' ? proj : undefined, days: typeof daysF === 'string' ? daysF : undefined, all: args.includes('--all') });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  const hm = (ts) => String(ts || '').replace('T', ' ').slice(5, 16);
  const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' '); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const list = (title, rows, fmt) => {
    if (!rows.length) return;
    console.log(`  ${title} (${rows.length})`);
    for (const x of rows.slice(0, lim)) console.log('    ' + fmt(x));
    if (rows.length > lim) console.log(`    … ${rows.length - lim} more (--limit)`);
  };
  const stateOf = (s) => s.kind === 'turn' ? `turn ${s.minutes ?? '?'}m${s.turn != null ? ' #' + s.turn : ''}`
    : s.kind === 'waiting' ? `waiting ${s.minutes ?? '?'}m` : s.kind === 'silent' ? `SILENT ${s.minutes}m`
    : s.kind === 'exit' ? `exit${s.reason ? ': ' + s.reason : ''}` : s.kind === 'alive' && s.minutes != null ? `alive, seen ${s.minutes}m ago` : s.kind;
  const who = (t) => t.assignee ? ` @${t.assignee}${t.assigneeKnown ? (t.assigneeOff ? ' (off)' : '') : ' (not a role)'}` : '';
  if (!r.registry.roles) console.log('(no roles declared — tracks are projects with open work; declare roles: hub resource set <role> --type role --attr rank=head|worker ...)');
  for (const t of r.tracks) {
    console.log(`\n── ${t.project}${t.heads.length ? ' · head ' + t.heads.join(', ') : ''} · done ${r.days}d ${t.counts.done} · next ${t.counts.next} · blocked ${t.counts.blocked}`);
    for (const w of t.rows) {
      const step = w.lastStep ? `${hm(w.lastStep.ts)} ${cut(w.lastStep.text, 70)}` : '·';
      console.log(`    ${w.state.kind === 'silent' || w.state.kind === 'unseen' ? '○' : w.state.kind === 'off' ? '-' : '●'} ${pad(w.role, 18)}${pad(w.rank, 7)}${pad(stateOf(w.state), 16)}${pad(w.task ? '#' + w.task : '', 14)}${step}`);
    }
    list('DONE', t.done, x => `${hm(x.done)}  #${x.id}  ${cut(x.title, 60)}${x.acceptance ? '  ← ' + (x.acceptance.agent || '') + ': ' + cut(x.acceptance.text, 60) : ''}`);
    list('NEXT', t.next, x => `#${x.id}  ${cut(x.title, 70)}${who(x)}${x.deadline ? ' ⏰' + x.deadline : ''}`);
    list('BLOCKED', t.blocked, x => `#${x.id}  ${cut(x.title, 60)}  ← waits on ${x.waitingOn.map(d => '#' + d.id).join(' ') || '?'}`);
    list('DECISIONS', t.decisions, x => `${hm(x.ts)}  ${x.verdict.toUpperCase()} ${x.sha.slice(0, 10)}${x.branch ? ' ' + x.branch : ''}${x.agent ? '  (' + x.agent + ')' : ''}`);
    for (const sn of t.sense || []) console.log(`  SENSOR ${sn.head} (${sn.node}): ${sn.pending.length ? sn.pending.join(' ') : 'nothing standing'}${sn.last ? ' · last woke ' + hm(sn.last.ts) : ''}`);
  }
  const w = r.waiting;
  console.log(`\n── WAITING FOR YOU`);
  list('owner queue', w.queue, x => `${x.role}  ${x.ageDays ?? '?'}d  from ${x.from}${x.task ? ' #' + x.task : ''}  ${cut(x.subject, 80)}`);
  list('your tasks', w.tasks, x => `#${x.id} [${x.project}]${x.deadline ? ' ⏰' + x.deadline : ''}${x.ready ? '' : ' (blocked)'}  ${cut(x.title, 70)}`);
  list('owner-go', w.ownerGo, x => `#${x.id} [${x.project}]  ${cut(x.title, 70)}${who(x)}`);
  const waited = (m) => m == null ? '?' : m < 120 ? m + 'm' : m < 2880 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd';
  list(`escalations to ${r.registry.fleet.join(', ') || 'the fleet'}, unanswered`, [...w.escalations].reverse(), x => `${x.key}  waiting ${waited(x.waitedMin)}${x.task ? '  #' + x.task : ''}  ${cut(x.subject, 70)}`);
  // what the answer says: the text after the key it quotes, else the entry without its stamp
  const said = (x) => { const t = x.answer.text, i = t.indexOf(x.key); return (i >= 0 && t.slice(i + x.key.length).replace(/^[\s:·—-]+/, '')) || t.replace(/^[-*+] \d{4}-\d{2}-\d{2} \d{2}:\d{2}:? */, ''); };
  list('answered in the last 24h', [...w.answered].reverse(), x => `${x.key}  answered ${hm(x.answer.ts)} after ${waited(x.waitedMin)}  ${cut(said(x), 70)}`);
  if (!w.queue.length && !w.tasks.length && !w.ownerGo.length && !w.escalations.length) console.log('  nothing');
  if (r.unknownAssignees.length) console.log(`\n  ⚠ open work on names that are not roles: ${r.unknownAssignees.join(', ')}  (hub lint)`);
  done(0);
});

command('recall', () => {
  const q = args[1] && !args[1].startsWith('-') ? args[1] : getFlag('-q');
  if (!q || typeof q !== 'string') die('Usage: hub recall "<what do we know about X>" [--project <slug>[,<slug>]] [--limit N] [--stale-days N]');
  const pj = getFlag('--project');
  let r;
  try { r = runRecall({ query: q, ...(typeof pj === 'string' ? { project: pj } : {}), limit: parseInt(String(getFlag('--limit') || '20'), 10), staleDays: parseInt(String(getFlag('--stale-days') || '30'), 10) }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  console.log(`recall "${r.query}" \u2014 ${r.total} hit(s), top ${r.hits.length}`);
  for (const h of r.hits) {
    console.log(`\n[${h.kind}] ${h.where}${h.asOf ? '  as of ' + h.asOf : ''}${h.stale ? `  \u26a0 ${h.ageDays}d old \u2014 was true then, verify` : ''}`);
    console.log('  ' + h.text.replace(/\n+/g, ' ').slice(0, 220));
  }
  if (r.hint) console.log('\n' + r.hint);
  done(0);
});

command('reflect', () => {
  const usage = 'Usage: hub reflect --project <project> [--since 7d|12h|<time>] [--level turn|head|fleet] [--json]\n' +
    '       hub reflect --promote --project <project> [--since 7d] [--json]\n' +
    '       hub reflect --accept <id> | --reject <id> [--reason "<why>"] --project <project> --by <head> [--since 7d]\n' +
    '       hub reflect --law "<the rule>" --project <project> --by <head>\n' +
    '       hub reflect --laws --project <project> [--json]\n' +
    '       hub reflect --retire <id|text> --reason "<why>" --project <project> --by <head>';
  const flag = (n) => { const v = getFlag(n); if (v === true) die(`${n} needs a value\n${usage}`); return v; };
  const project = flag('--project') ?? flag('-p');
  if (!project) die(usage);
  const since = flag('--since') ?? undefined;
  const accept = flag('--accept'), reject = flag('--reject');
  const law = flag('--law');
  const retire = flag('--retire');
  if (retire != null) {
    if (law != null || accept != null || reject != null) die(`--retire alone, not with --law, --accept or --reject\n${usage}`);
    let v;
    try { v = runLawRetire({ project, law: retire, reason: flag('--reason') ?? undefined, by: authorOrDie('--by') }); }
    catch (e) { die(e.message); }
    console.log(`law of ${v.project} retired, ${v.left} left: ${v.rule}\n  moved to ${v.history}`);
    done(0);
  }
  if (law != null) {
    if (accept != null || reject != null) die(`--law with --accept or --reject, not both\n${usage}`);
    let v;
    try { v = runLaw({ project, rule: law, verdict: 'accept', by: authorOrDie('--by'), reason: flag('--reason') ?? undefined }); }
    catch (e) { die(e.message); }
    console.log(`law of ${v.project}, in its card's ${v.section} section: ${v.rule}`);
    done(0);
  }
  if (accept != null || reject != null) {
    if (accept != null && reject != null) die(`--accept or --reject, not both\n${usage}`);
    let v;
    try { v = runLaw({ project, since, id: accept ?? reject, verdict: accept != null ? 'accept' : 'reject', by: authorOrDie('--by'), reason: flag('--reason') ?? undefined }); }
    catch (e) { die(e.message); }
    console.log(v.verdict === 'accepted' ? `law of ${v.project}, in its card's ${v.section} section: ${v.rule}` : `rejected for ${v.project}: ${v.rule}`);
    done(0);
  }
  if (args.includes('--laws')) {
    const laws = projectLaws(project);
    if (args.includes('--json')) { console.log(JSON.stringify(laws)); done(0); }
    for (const l of laws) console.log(`- ${l.rule}`);
    const kb = Buffer.byteLength(laws.map(l => l.line).join('\n'), 'utf8');
    if (kb > lawsLimit(project).bytes) console.error(`  ${laws.length} laws, ${(kb / 1024).toFixed(1)} KB, read by every role at the start of every session: retire what no longer holds (hub reflect --retire <id> --reason "<why>"; --json shows the ids)`);
    done(0);
  }
  if (args.includes('--promote')) {
    let p;
    try { p = runPromote({ project, since }); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify(p)); done(0); }
    console.log(`${p.project}: ${p.candidates.length} candidate(s) for the project's laws since ${p.since} ` +
      `(a rule said by 2 roles), ${p.laws.length} law(s) already`);
    for (const c of p.candidates) {
      console.log(`\n  ${c.id}  ×${c.count}  ${Object.entries(c.by).map(([r, n]) => `${r} ${n}`).join(', ')}; last ${c.last}` +
        (c.rejected ? `; said again since its rejection ${c.rejected}` : ''));
      console.log(`    ${c.rule}`);
      for (const v of c.variants.slice(0, 3)) console.log(`    ~ ×${v.count} ${v.rule.slice(0, 200)}`);
      if (c.variants.length > 3) console.log(`    ~ … ${c.variants.length - 3} more wording(s)`);
    }
    if (p.candidates.length) console.log(`\naccept: hub reflect --accept <id> --project ${p.project} --by <head>` +
      `\nreject: hub reflect --reject <id> --project ${p.project} --by <head> --reason "<why>"`);
    done(0);
  }
  let r;
  try { r = runReflect({ project, since, level: flag('--level') ?? undefined }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  const nz = (o) => Object.entries(o).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ');
  const roles = Object.keys(r.roles);
  console.log(`${r.project}: ${r.reflections} reflection(s) since ${r.since}${r.level ? ', level ' + r.level : ''}` +
    (roles.length ? `, from ${roles.length} role(s)` : ''));
  for (const role of roles) {
    const p = r.roles[role];
    console.log(`  ${role}  ${p.reflections}: ${nz(p.result)}${p.idle ? ` (${p.idle} found no work)` : ''} · obstacles: ${nz(p.obstacle)}`);
  }
  const obs = Object.entries(r.obstacles).filter(([k, o]) => o.count && k !== 'none');
  if (obs.length) console.log('\nobstacles');
  for (const [k, o] of obs) {
    console.log(`  ${k} ${o.count}`);
    for (const f of o.facts) console.log(`    ${f.ts} ${f.role}: ${f.fact.slice(0, 200)}`);
  }
  if (r.rules.length) console.log('\nrules proposed more than once');
  for (const g of r.rules) {
    console.log(`  ×${g.count} ${g.rule.slice(0, 200)}  (${g.roles.join(', ')}; last ${g.last})`);
    for (const v of g.variants.slice(0, 3)) console.log(`    ~ ×${v.count} ${v.rule.slice(0, 200)}`);
    if (g.variants.length > 3) console.log(`    ~ … ${g.variants.length - 3} more wording(s)`);
  }
  if (r.exampleRule.count) console.log(`\nthe example's rule, not counted as a rule: ×${r.exampleRule.count}  (${r.exampleRule.roles.join(', ')})`);
  if (r.decisions.length) console.log('\ndecisions');
  for (const d of r.decisions) console.log(`  ${d.ts} ${d.role} ${d.verdict}${d.reason ? ' (' + d.reason + ')' : ''}: ${d.rule.slice(0, 200)}`);
  done(0);
});

/* hub noise: a window's writes by kind and the share of decisions (task 387). */
command('noise', () => {
  const since = getFlag('--since');
  if (since === true) die('--since needs a value: 24h, 7d or a time');
  let r; try { r = runNoise({ since: since || '24h', root: resolveQueueRoot() }); } catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  const J = r.journal;
  console.log(`since ${r.since} (${r.days} day(s))`);
  console.log(`journal: ${J.entries} entries, ${J.perDay} a day (goal ${J.goalPerDay}${J.overGoal ? ', over it' : ''}), ${J.kb} KB; decisions ${J.decisions} (${J.decisionShare}%)`);
  for (const [k, v] of Object.entries(J.byKind)) console.log(`  ${String(v.perDay).padStart(5)}/day  ${k}`);
  console.log(`card log: ${r.cardLog.perDay}/day · reflections kept here: ${r.reflectionsHere.perDay}/day · queue messages: ${r.queues.perDay}/day`);
  done(0);
});

command('rules', () => {
  const app = getFlag('--append');
  if (typeof app === 'string') {
    const r = runRules({ append: app, by: authorOrDie('--by'), teamRoot: resolveQueueRoot() });
    console.log(`amended ${r.file}:\n  ${r.appended}`);
    done(0);
  }
  const r = runRules({ teamRoot: resolveQueueRoot() });
  if (!r.exists) { console.log(r.hint); done(1); }
  console.log(r.text);
  done(0);
});

command('operator', () => {
  const r = runOperatorGet();
  if (!r.exists) { console.log(r.hint + '\n\nsuggested sections:\n' + r.scaffold); done(1); }
  console.log(r.card);
  done(0);
});

command('audit', () => {
  const days = parseInt(String(getFlag('--days') || '7'), 10);
  const apply = args.includes('--apply');
  const queues = queueSummaryForBrief({ root: resolveQueueRoot() });
  let r;
  try { r = runAudit({ days, apply, queues, by: apply ? authorOrDie('--by') : undefined }); }
  catch (e) { die(e.message); }
  // the findings as data: a caller that carries them on (a fleet's own auditor) reads fields, not lines
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(r.findings.length ? 1 : 0); }
  console.log(`── AUDIT · ${r.generated} · window ${days}d ──`);
  for (const n of r.notes) console.log('  note: ' + n);
  const N = r.numbers;
  console.log(`\nNUMBERS (a thermometer, not a verdict):`);
  console.log(`  journal entries: ${N.journalEntries} · open tasks: ${N.openTasks}`);
  console.log(`  attention share: ` + (Object.entries(N.attentionShare).map(([p, n]) => `${p} ${Math.round((n / (N.journalEntries || 1)) * 100)}%`).join(' · ') || 'none'));
  console.log(`  closed by category: ` + (Object.entries(N.closedByCat).map(([k, v]) => `${k} ${v.closed}`).join(' · ') || 'none'));
  console.log(`  closed by assignee: ` + (N.closedByAssignee.map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'));
  if (!r.findings.length) { console.log('\nno findings — declarations and behaviour agree'); done(0); }
  console.log(`\nFINDINGS (${r.findings.length}):`);
  for (const f of r.findings) {
    const mark = f.severity === 'high' ? '!' : f.severity === 'med' ? '~' : ' ';
    console.log(` ${mark} [${f.id}] ${f.what}`);
    console.log(`     rule: ${f.law}${f.lawSince ? ' (recorded ' + f.lawSince + ')' : f.lawDeclared ? '' : '  ← engine default; declare yours in rules.json → laws'}`);
    console.log(`     fix:  ${f.fix}`);
  }
  if (apply) {
    console.log(`\nfiled ${r.filed.length} incident(s)` + (r.filed.length ? ': #' + r.filed.map(x => x.task).join(' #') : '') +
      (r.skipped.length ? `; ${r.skipped.length} already open (deduped by key)` : ''));
    console.log('one report written to project "general"');
  } else {
    console.log('\nnothing filed. Re-run with --apply --by <you> to turn each finding into an incident task (a key already open is never filed twice).');
  }
  done(r.findings.length ? 1 : 0);
});

command('lint', () => {
  const r = runLint({});
  for (const n of r.notes) console.log('note: ' + n);
  if (!r.findings.length) {
    console.log('lint: nothing to report' + (r.enforced.length ? '  (enforced: ' + r.enforced.join(', ') + ')' : '  (no rule is enforced — see rules.json → strict)'));
    done(0);
  }
  for (const f of r.findings) {
    console.log(`${f.enforced ? '!' : ' '} [${f.id}] ${f.what}`);
    console.log(`    rule: ${f.law}${f.lawSince ? ' (' + f.lawSince + ')' : ''}${f.lawDeclared ? '' : '  ← not declared locally; add it to rules.json → laws so an incident can quote YOU'}`);
    console.log(`    fix:  ${f.fix}`);
  }
  console.log(`\n${r.findings.length} finding(s). Enforced: ${r.enforced.length ? r.enforced.join(', ') : 'none'} — turn a rule on in ${path.join(HUB, 'rules.json')} → strict.`);
  done(1);
});
