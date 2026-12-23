/**
 * audit-audit.mjs — declarations against behaviour.
 */
import fs from 'node:fs';
import path from 'node:path';
import { privilegedTaskEvent } from '../keys.mjs';
import { isDefectTask, defectFields, isDefectBypass, DEFECT_FIELDS_396 } from '../defect.mjs';
import { now, parseTs } from '../base/env.mjs';
import { requireAuthor } from '../base/guard.mjs';
import { sh } from '../base/git.mjs';
import { canonProject, headingFor, isPlaceholder, liveHeading, modeClass, modeOf, projectCards, sectionBody } from './cards-read.mjs';
import { ROLE_GONE, goalClosure, lawFor, ownerRoles, projectGoal, roleRegistry, rulesConfig } from './rules-read.mjs';
import { loadClaims } from './claims-store.mjs';
import { cardStamp, digestLag, journalEntries, lastDecisionByProject, lastJournalByProject } from './journal-read.mjs';
import { loadPresence, presenceSnapshots } from './presence-presence.mjs';
import { loadTasks, readTaskEvents } from './tasks-store.mjs';
import { runTaskAdd } from './tasks-commands.mjs';
import { ownerWaiting } from './views-next.mjs';
import { runReport } from './report-report.mjs';
import { queueReaderConflicts, readerConflictText } from './audit-lint.mjs';

/* ── Audit: what was declared against what happened ──
 * This is a role that was run BY HAND for weeks before it was allowed to become code — the same
 * road harvest took. What it found, repeatedly, is why it exists: gates expire in silence, and
 * the share of attention a project actually gets diverges from the mode its own card declares by
 * an order of magnitude. Neither is a mistake anyone makes on purpose; both are invisible without
 * arithmetic.
 *
 * Three properties are deliberate, and each one is a refusal:
 *
 * NOT A DASHBOARD. The output is incidents — tasks somebody owns — plus one report. A number on a
 * screen changes nothing after the tab is closed.
 *
 * IT QUOTES THE OWNER, NOT ITSELF. Every incident carries the rule it enforces and the date that
 * rule was written (rules.json → laws). The only authority reliably accepted here is one's own
 * past self with a date on it; an engine's opinion is worth nothing by comparison.
 *
 * A WEEKLY RUN MUST NOT PILE UP. Every finding has a stable key, stamped into the incident text
 * as [audit:<key>]; applying skips a key that is already open. Otherwise the fifth run has filed
 * the same five incidents five times and the backlog is the noise it was meant to remove. */
const DEFECT_GUARD_SINCE = '2026-12-08T08:00:00Z';   // when the class guard reached the fleet (task 396)
const DEFECT_TWO_REFACTORS_SINCE = '2026-12-08T12:30:00Z';   // when code and tests were asked apart (task 402)
// from 940d65b on every close, text edit and accept carries its author (signTaskEvent);
// one without is written by an older install still being run on its node
const AUTHORED_SINCE = '2026-12-08T05:30:00Z';   // when it reached the fleet
const AUDIT_DEFAULTS = {
  'defect-closed-bare': 'A bug is fixed by generalising its class of error and refactoring the code and the tests: a defect closes with its class, its sites, both refactors and the guard named.',
  'defect-bypass': 'A defect closed past the class guard is allowed and seen.',
  'old-writer': 'A rule the hub enforces holds only where the hub that enforces it runs: every hubd a node runs is the current one.',
  'gate-expired': 'A money bet whose gate date has passed without a verdict goes to background; coming back needs a DECIDE with a new date.',
  'attention-vs-mode': 'A card declares what a project IS; where the journal goes declares what it is really getting. When they disagree, one of the two is a lie.',
  'button-stale': 'A package waiting on the owner is either decided or withdrawn — an unanswered button is a decision made by default.',
  'card-behind-journal': 'A card that stopped following its own project misinforms every session that reads it next.',
  'task-without-project': 'Work with no project cannot be prioritised against anything.',
  'task-status-unknown': 'A task is open or done; any other status is a task neither list shows.',
  'task-project-without-card': 'A task belongs to a project that has a card; a project that is only a word on tasks has no head, no goal and no reader.',
  'task-duplicate': 'One piece of work is one task; the same text open twice is done twice or by nobody.',
  'goal-names-no-work': 'A goal says what the project works toward: an open goal waits on open work, and a reached one is replaced.',
  'goal-edge-reversed': 'The goal waits on its work, not the work on the goal: a task that depends on the goal can never be handed out toward it.',
  'role-silent-with-work': 'Work assigned to a role that does not run is work assigned to nobody.',
  'owner-backlog': 'A decision only the owner can make is either made or withdrawn; carrying it is the third option nobody chose.',
  'report-at-end-only': 'A finding is written as FACT: at the moment of the finding; a report that lies entirely in the last minutes of a session is the findings that were not.',
  'work-without-journal': 'Commits without a journal are work nobody else can build on; the repository knows what changed, only the journal knows what was learned.',
  'two-readers-one-queue': 'A work queue has one reader; a second one either takes half the orders unseen or carries out every order twice.',
};

/**
 * Compare declarations with behaviour. Read-only unless `apply` is set.
 *
 * @param {{days?:number, apply?:boolean, by?:string, staleButtonDays?:number}} a
 */
export function runAudit(a = {}) {
  const days = a.days ?? 7;
  const staleButtonDays = a.staleButtonDays ?? 7;
  const { money } = rulesConfig();
  const today = new Date().toISOString().slice(0, 10);
  const nowMs = Date.now();
  const findings = [];
  const notes = [];
  const gatesHeading = headingFor('gates');
  const cards = projectCards();
  const tasks = loadTasks().tasks;
  const open = tasks.filter(t => t.status === 'open');

  // (1) Gates x calendar. A date in the gate that has passed, with no decision recorded since —
  //     the decision is what turns an expiry into a verdict, so its absence IS the finding.
  if (!money.length) notes.push('gates x calendar checked nothing: no money bets declared (rules.json -> money).');
  /* A YEAR of journal, read only if something can use it. Nothing below consults decisionsSince
   * unless a money bet is declared, and `money` is empty until someone declares one — so on an
   * undeclared hub this scan cost 460 of the 472ms runAudit took and answered no question at all.
   * That mattered the moment the audit started riding on hub_brief: the price of a check that
   * checks nothing is paid by every call that carries it. */
  const decisionsSince = {};
  if (money.length) {
    // From the per-file index lastJournalByProject keeps: a year of journal read whole for this
    // was most of a brief's time and memory once the hub held 78 MB of it.
    const yearAgo = Date.now() - 365 * 86400000;
    for (const [p, ts] of Object.entries(lastDecisionByProject())) if (parseTs(ts).getTime() >= yearAgo) decisionsSince[p] = ts;
  }
  for (const c of cards) {
    if (!money.includes(c.slug)) continue;
    const body = sectionBody(c.text, liveHeading(c.text, 'gates'));
    if (isPlaceholder(body)) continue;
    const dates = (body.match(/\d{4}-\d{2}-\d{2}/g) || []).sort();
    const last = dates[dates.length - 1];
    if (!last || last >= today) continue;
    const decided = decisionsSince[c.slug];
    if (decided && decided.slice(0, 10) > last) continue;   // a verdict was recorded after the date
    findings.push({ id: 'gate-expired', key: `gate-expired:${c.slug}:${last}`, severity: 'high', project: c.slug,
      what: `${c.slug}: gate date ${last} passed with no decision recorded since`,
      fix: `either DECIDE a new date or let it drop to background — hub decide "<verdict>" --why "<why>" -p ${c.slug}` });
  }

  // (2) Attention x declared MODE. Both directions are wrong in the same way: a card that says
  //     one thing while the journal says another.
  // Four fields of each entry in the window, in one pass: the whole entries, kept and sorted, were
  // most of what a brief still held at its peak, and nothing here needs them whole or in order.
  const windowAll = [];
  {
    const from = Date.now() - days * 86400000;
    for (const e of journalEntries(from))
      if (parseTs(e.ts).getTime() >= from) windowAll.push({ project: e.project, agent: e.agent, ts: e.ts, kind: e.kind });
  }
  const windowEntries = windowAll.filter(e => e.project);
  const total = windowEntries.length;
  const share = {};
  for (const e of windowEntries) share[e.project] = (share[e.project] || 0) + 1;
  if (!total) notes.push(`attention x mode checked nothing: no journal entries in the last ${days}d.`);
  for (const c of cards) {
    const cls = modeClass(modeOf(c.text));
    if (!cls || !total) continue;
    const pct = Math.round(((share[c.slug] || 0) / total) * 100);
    if ((cls === 'background' || cls === 'idea') && pct > 30) {
      findings.push({ id: 'attention-vs-mode', key: `attention-vs-mode:${c.slug}:over`, severity: 'med', project: c.slug,
        what: `${c.slug} declares MODE ${cls} but took ${pct}% of ${total} journal entries in ${days}d`,
        fix: `either promote it in the card (MODE:) or move the work — one of the two is currently false` });
    }
    if (cls === 'active' && money.includes(c.slug) && pct < 10) {
      findings.push({ id: 'attention-vs-mode', key: `attention-vs-mode:${c.slug}:under`, severity: 'med', project: c.slug,
        what: `${c.slug} is a declared money bet in MODE active but took only ${pct}% of ${total} journal entries in ${days}d`,
        fix: 'either it is not active (say so in the card) or it is starved (schedule it)' });
    }
  }

  // (3) Buttons that nobody pressed. Not a slow decision — an unmade one.
  //     The rows come from the CALLER: queue.mjs imports this file, so reading queues from here
  //     would close an import cycle, and every tool here is synchronous by contract (see
  //     setHubBase) so a dynamic import is not an option either. Absent rows = say so.
  if (Array.isArray(a.queues)) {
    for (const r of a.queues) {
      if (!r.isButton || !(r.pending > 0) || (r.ageDays ?? 0) < staleButtonDays) continue;
      findings.push({ id: 'button-stale', key: `button-stale:${r.role}:${r.oldestWaiting || ''}`, severity: 'high', role: r.role,
        what: `${r.pending} item(s) waiting in the owner queue "${r.role}", oldest ${r.ageDays}d`,
        fix: 'decide it or withdraw it — an unanswered button decides by default' });
    }
  } else {
    notes.push('stale buttons not checked: the caller passed no queue rows (hub audit and the MCP tool both do).');
  }

  // (4) Cards that stopped following their own project — the same lag hub_status marks, filed.
  const lastJournal = lastJournalByProject();
  for (const c of cards) {
    const touched = cardStamp(c.text).at;
    if (!touched) continue;
    const lag = digestLag(touched, lastJournal[c.slug], 14);
    if (lag) findings.push({ id: 'card-behind-journal', key: `card-behind-journal:${c.slug}`, severity: 'med', project: c.slug,
      what: `${c.slug}: card last touched ${touched}, its journal moved on ${lag.daysBehind}d further (to ${lag.lastJournal})`,
      fix: `re-sync the digest: hub card ${c.slug} -m "<what is true now>" --by <you>` });
  }

  // (5) Orphans.
  for (const t of open.filter(t => !t.project)) {
    findings.push({ id: 'task-without-project', key: `task-without-project:${t.id}`, severity: 'low', task: t.id,
      what: `#${t.id} has no project`, fix: 'assign one, or close it' });
  }

  /* (5a) The ledger against itself. An audit by hand (17.12) found what no pass here looked at:
   * five tasks in statuses the hub does not have (closed, in_progress), so neither the open list
   * nor the closed one showed them; tasks filed under "projects" that were a role's or a node's
   * name; the same order open twice; a goal whose 47 dependencies were all closed while the three
   * open defects of the track depended ON the goal; thirteen roles switched off in the fleet and
   * still live on their cards, holding tasks. Each is computable from the ledger alone. */
  // START_LEDGER_INTEGRITY
  for (const t of tasks.filter(t => t.status !== 'open' && t.status !== 'done')) {
    findings.push({ id: 'task-status-unknown', key: `task-status-unknown:${t.id}`, severity: 'med', project: t.project, task: t.id,
      what: `#${t.id} [${t.project || 'no project'}] has status "${t.status}": neither open nor done, so no list shows it`,
      fix: `hub task done ${t.id} --why "<ground>" --by <you>, or hub task update ${t.id} --status open --by <you>` });
  }
  const cardSlugs = new Set(projectCards({ includeReserved: true }).map(c => c.slug));
  const strays = new Map();
  for (const t of open) {
    if (!t.project || cardSlugs.has(t.project) || cardSlugs.has(canonProject(t.project))) continue;
    strays.set(t.project, [...(strays.get(t.project) || []), t.id]);
  }
  for (const [p, ids] of strays) {
    findings.push({ id: 'task-project-without-card', key: `task-project-without-card:${p}`, severity: 'med',
      what: `${ids.length} open task(s) in "${p}", which has no card: ${ids.slice(0, 6).map(i => '#' + i).join(' ')}${ids.length > 6 ? ' …' : ''}`,
      fix: 'move them to the project they are work for, or give the project a card (hub card)' });
  }
  const sameText = new Map();
  for (const t of open) {
    const body = String(t.text || '').split(/\s+/).filter(Boolean).join(' ').toLowerCase();
    if (!body) continue;
    const k = (t.project || '') + '\n' + body;
    sameText.set(k, [...(sameText.get(k) || []), t]);
  }
  for (const group of sameText.values()) {
    if (group.length < 2) continue;
    const ids = group.map(t => String(t.id)).sort();
    findings.push({ id: 'task-duplicate', key: `task-duplicate:${ids[0]}`, severity: 'low', project: group[0].project, task: group[0].id,
      what: `${ids.map(i => '#' + i).join(' ')} [${group[0].project || 'no project'}] are open with the same text`,
      fix: 'keep one, close the rest with the id of the kept one as the ground' });
  }
  const taskById = new Map(tasks.map(t => [String(t.id), t]));
  for (const c of cards) {
    const g = projectGoal(c.slug);
    if (!g) continue;
    const goal = taskById.get(String(g));
    if (!goal) continue;   // a Goal section in prose: the first number in it is not a task id
    if (goal.status !== 'open') {
      findings.push({ id: 'goal-names-no-work', key: `goal-names-no-work:${c.slug}:${g}`, severity: 'high', project: c.slug,
        what: `${c.slug}: its goal #${g} is closed, so the project works toward nothing the hub can read`,
        fix: `hub goal ${c.slug} <task-id> --by <head>, or hub goal ${c.slug} --clear` });
      continue;
    }
    const reversed = open.filter(t => (Array.isArray(t.depends_on) ? t.depends_on : []).some(d => String(d) === String(g)));
    if (reversed.length) {
      findings.push({ id: 'goal-edge-reversed', key: `goal-edge-reversed:${c.slug}:${g}`, severity: 'high', project: c.slug, task: goal.id,
        what: `${c.slug}: ${reversed.slice(0, 6).map(t => '#' + t.id).join(' ')}${reversed.length > 6 ? ' …' : ''} depend on the goal #${g}; the goal waits on none of them, so hub now never hands them out as work toward it`,
        fix: `turn the edge: hub task update ${g} --needs <those ids> --by <head>, and drop #${g} from theirs` });
    }
    if (goalClosure(tasks, g).size === 1 && !reversed.length) {
      findings.push({ id: 'goal-names-no-work', key: `goal-names-no-work:${c.slug}:${g}`, severity: 'high', project: c.slug, task: goal.id,
        what: `${c.slug}: its goal #${g} is open and waits on no open task, so nothing is handed out toward it`,
        fix: `close it if it is reached, or name what is left: hub task update ${g} --needs <ids> --by <head>` });
    }
  }
  const lastBeat = new Map();
  const beat = (rec) => {
    const ms = rec && rec.last_seen ? parseTs(rec.last_seen).getTime() : NaN;
    if (!Number.isFinite(ms)) return;
    for (const name of new Set([rec.role, rec.agent].filter(Boolean))) if (!(lastBeat.get(name) >= ms)) lastBeat.set(name, ms);
  };
  for (const rec of loadPresence()) beat(rec);
  for (const snap of presenceSnapshots()) for (const rec of snap.agents || []) beat(rec);
  // a session at a terminal sends no heartbeat and still works: its line in the journal is its pulse.
  // The owner is a role nobody runs; what waits on the owner is the owner-backlog finding.
  const wroteInWindow = new Set(windowAll.map(e => e.agent).filter(Boolean));
  const ownerNames = new Set(ownerRoles());
  if (lastBeat.size) {
    for (const [name, role] of roleRegistry()) {
      if (ROLE_GONE.has(role.status) || role.status === 'standby' || role.rank === 'owner' || ownerNames.has(name)) continue;
      const held = open.filter(t => t.assignee === name);
      const seen = lastBeat.get(name);
      if (!held.length || seen >= nowMs - days * 86400000 || wroteInWindow.has(name)) continue;
      findings.push({ id: 'role-silent-with-work', key: `role-silent-with-work:${name}`, severity: 'med', project: role.project || undefined,
        what: `role ${name} holds ${held.length} open task(s) and ${seen ? 'last ran ' + Math.round((nowMs - seen) / 86400000) + 'd ago' : 'has sent no heartbeat'}, with no journal line in ${days}d; its card says ${role.status}`,
        fix: `if it is switched off: hub role off ${name} --heir <role> --why "<the owner's word>" --by <you>; if not, start it` });
    }
  } else notes.push('role-silent-with-work: this hub holds no presence record, so the pass checked nothing');
  // END_LEDGER_INTEGRITY

  /* (6) The owner's own backlog — ONE finding, not one per task. Thirty-one separate incidents
   * saying "the owner has not decided this" is a backlog about a backlog, and the reader it needs
   * is the person it would be shouting at. Keyed on the oldest item, so a weekly run refiles only
   * when the oldest one changes — which is exactly when something actually moved. */
  const waiting = ownerWaiting(tasks, { today, limit: 5 });
  if (waiting.count && (waiting.oldestDays ?? 0) >= staleButtonDays) {
    findings.push({ id: 'owner-backlog', key: `owner-backlog:${waiting.items[0] ? waiting.items[0].id : 'none'}`,
      severity: waiting.overdue ? 'high' : 'med',
      what: `${waiting.count} open task(s) only the owner can move, oldest ${waiting.oldestDays}d` +
        (waiting.overdue ? `, ${waiting.overdue} past its deadline` : '') +
        (waiting.unknownAge ? ` (${waiting.unknownAge} with no created stamp)` : ''),
      fix: 'hub agenda shows them as ownerButtons — decide, delegate or close; an unanswered one decides by default' });
  }

  /* (7) The end-of-session dump. Two days of audit work, dozens of findings, and not one journal
   * line until 08:38 on the third morning — not laziness, ritual: the protocol said "ONE report at
   * session end", and fleet sessions compact rather than end, so the moment never came and the
   * findings left with the context (task maple-80). Computable from timestamps alone: an
   * agent's structured entries for a day all fall within two minutes at the END of a trace that is
   * at least half an hour long. The trace is every timestamp the hub holds for that agent that
   * day — journal lines of any kind, tasks it created, claims it took, its presence record.
   * Heartbeats keep no history, so "session" is approximated by the calendar day; the notes say so.
   * A thermometer, never a gate: nothing is blocked, and --apply files one incident per (agent, day). */
  const ACT_KINDS = new Set(['decision', 'done', 'note', 'broken', 'blocked']);
  const sinceMs = nowMs - days * 86400000;
  const dayOf = (ts) => String(ts || '').slice(0, 10);
  const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);
  const trace = new Map();
  let extraSignals = 0;
  const addPoint = (agent, ts, structured) => {
    if (!agent || !ts) return;
    const ms = parseTs(ts).getTime();
    if (!Number.isFinite(ms) || ms < sinceMs) return;
    const k = agent + '|' + dayOf(ts);
    let t = trace.get(k);
    if (!t) trace.set(k, t = { agent, day: dayOf(ts), points: [], structured: [] });
    t.points.push(ms);
    if (structured) t.structured.push(ms); else extraSignals++;
  };
  for (const e of windowAll) addPoint(e.agent, e.ts, ACT_KINDS.has(e.kind));
  // the folded tasks hold who created each and when; every event of every task was read for this
  for (const t of tasks) if (t.by && t.created) addPoint(t.by, t.created, false);
  for (const c of (loadClaims().claims || [])) addPoint(c.agent, c.since, false);
  for (const p of loadPresence()) addPoint(p.agent, p.last_seen, false);
  for (const t of trace.values()) {
    if (t.structured.length < 3) continue;
    const s = [...t.structured].sort((x, y) => x - y), p = [...t.points].sort((x, y) => x - y);
    const spanMin = (p[p.length - 1] - p[0]) / 60000, burstMin = (s[s.length - 1] - s[0]) / 60000;
    if (spanMin < 30 || burstMin > 2 || s[0] < p[p.length - 1] - 2 * 60000) continue;
    findings.push({ id: 'report-at-end-only', key: `report-at-end-only:${t.agent}:${t.day}`, severity: 'med', agent: t.agent,
      what: `${t.agent} on ${t.day}: ${s.length} structured entries, all within ${Math.max(1, Math.ceil(burstMin))} min at the end of a ${Math.round(spanMin)}-min trace (first activity ${hhmm(p[0])}, last ${hhmm(p[p.length - 1])} UTC)`,
      fix: 'write FACT:/DECIDE: at the moment of the finding — a compacting session never reaches "the end"; after a compaction resume from hub_context, not from memory' });
  }
  notes.push(extraSignals
    ? 'report-at-end-only: traces are journal lines + task creations + claims + presence records; heartbeats keep no history, so a session is approximated by the calendar day.'
    : `report-at-end-only: no task creations, claims or presence records in ${days}d — traces are journal-only, and a session is approximated by the calendar day.`);

  /* (8) Work that left no journal. The weaker signal: a project whose local checkout gained commits
   * in the window while its journal gained nothing. Only checkable where the card's recorded
   * `- path:` exists on THIS node with a .git — elsewhere the check says it checked nothing. Never on
   * a remote transport: a card's `- path:` is tenant-written text, and this runs git in it. */
  if (a.git !== false && a.local !== false) {
    let checked = 0;
    const gitDays = Math.max(1, parseInt(days, 10) || 7);
    for (const c of cards) {
      const p = (c.text.match(/^- path: (.+)$/m) || [])[1];
      if (!p || checked >= 20) continue;
      const dir = p.trim();
      if (!fs.existsSync(path.join(dir, '.git'))) continue;
      checked++;
      const commits = sh(`git log --since="${gitDays} days ago" --format=%h`, dir).split('\n').filter(Boolean).length;
      if (commits >= 5 && !(share[c.slug] > 0)) {
        findings.push({ id: 'work-without-journal', key: `work-without-journal:${c.slug}`, severity: 'med', project: c.slug,
          what: `${c.slug}: ${commits} commit(s) in ${dir} over ${gitDays}d and not one journal entry`,
          fix: `the work happened — say what was learned: hub report -p ${c.slug} with FACT:/DECIDE: lines, as you go` });
      }
    }
    if (!checked) notes.push('work-without-journal checked nothing: no card records a local `- path:` with a git checkout on this node.');
  }

  // (9) Two readers of one work queue (queueReaderConflicts): declared one reader, observed two.
  for (const c of queueReaderConflicts()) {
    findings.push({ id: 'two-readers-one-queue', key: `two-readers-one-queue:${c.role}:${c.how}`, severity: 'high', role: c.role, ...readerConflictText(c) });
  }

  /* (10) A defect closed without its class fixed (task 396). The guard refuses it from 0.9.92 on;
   * what reaches the audit is a close by a server older than the guard, or one forced past it — the
   * second is listed apart, low, as the visible bypass it is meant to be. Closes before the guard
   * existed are not findings. */
  const defectsClosed = tasks.filter(t => t.status === 'done' && t.done && isDefectTask(t) &&
    parseTs(t.done).getTime() >= Math.max(nowMs - days * 86400000, Date.parse(a.defectSince || DEFECT_GUARD_SINCE)));
  const defectNumbers = { closed: defectsClosed.length, bare: 0, bypassed: 0 };
  for (const t of defectsClosed) {
    // judged by the rule in force when it was closed: one "refactor:" line until task 402
    let { missing } = defectFields(t.why);
    if (missing.length && parseTs(t.done).getTime() < Date.parse(a.defectTwoSince || DEFECT_TWO_REFACTORS_SINCE)) missing = defectFields(t.why, DEFECT_FIELDS_396).missing;
    if (!missing.length) continue;
    const bypass = isDefectBypass(t.why);
    defectNumbers[bypass ? 'bypassed' : 'bare']++;
    findings.push({ id: bypass ? 'defect-bypass' : 'defect-closed-bare', key: `${bypass ? 'defect-bypass' : 'defect-closed-bare'}:${t.id}`,
      severity: bypass ? 'low' : 'high', project: t.project, task: t.id,
      what: `#${t.id} [${t.project}], a defect, closed ${t.done} without ${missing.join(', ')}${bypass ? ', by force' : ''}`,
      fix: bypass ? 'a forced close is allowed and seen: if the class was not fixed, reopen it or file the class as its own task'
        : 'reopen it, or file the class fix as its own task; it was closed by a hubd older than the guard: if that session still runs, it needs one restart' });
  }

  /* (11) A write by an old hubd (task 396, its class). A guard holds only in the code that has it: a
   * node with a second copy of hubd (a toolchain prefix, a user's own npm prefix), which no rollout
   * reaches, runs it whenever a role calls it by its path, and every close, task and text it
   * writes passes guards it predates (09.12: a hubd of September closed a defect bare and filed
   * eight tasks whose text was another task's id). The hub cannot stop old code; it sees what the
   * code wrote: a close, a text edit or an accept with no author on it. */
  const oldWrites = new Map();
  const owSince = Math.max(nowMs - days * 86400000, Date.parse(a.authoredSince || AUTHORED_SINCE));
  for (const e of readTaskEvents()) {
    if (e.by || !privilegedTaskEvent(e) || parseTs(e.ts).getTime() < owSince) continue;
    const n = e._file || e.node;   // the log it lives in is the node that wrote it; e.node is where the task began
    const g = oldWrites.get(n) || (oldWrites.set(n, { n: 0, ids: [], last: '' }), oldWrites.get(n));
    g.n++; if (g.ids.length < 8 && !g.ids.includes(e.id)) g.ids.push(e.id); if (String(e.ts) > g.last) g.last = String(e.ts);
  }
  for (const [n, g] of oldWrites) {
    findings.push({ id: 'old-writer', key: `old-writer:${n}`, severity: 'high', node: n,
      what: `${n}: ${g.n} task change(s) written by a hubd older than the one rolled out (a close, a text or an accept with no author), last ${g.last}: ${g.ids.map(i => '#' + i).join(' ')}`,
      fix: `a process on ${n} runs a second copy of hubd: \`hub self-update\` there names every copy besides the install; remove each, point what called it at the install, and restart what held one` });
  }

  // The thermometer: reported, never filed. A rate is not a violation, and dressing one up as an
  // incident is how an audit loses the reader it needs.
  const closedInWindow = tasks.filter(t => t.status === 'done' && t.done && parseTs(t.done).getTime() >= nowMs - days * 86400000);
  const rate = (list) => {
    const by = {};
    for (const t of list) {
      const k = t.cat || t.kind || 'none';
      by[k] = by[k] || { closed: 0 };
      by[k].closed++;
    }
    return by;
  };
  const numbers = {
    windowDays: days,
    journalEntries: total,
    attentionShare: Object.fromEntries(Object.entries(share).sort((x, y) => y[1] - x[1]).slice(0, 10)),
    closedByCat: rate(closedInWindow),
    closedByAssignee: Object.entries(closedInWindow.reduce((acc, t) => {
      const k = t.assignee || 'unassigned'; acc[k] = (acc[k] || 0) + 1; return acc;
    }, {})).sort((x, y) => y[1] - x[1]).slice(0, 10),
    openTasks: open.length,
    defects: defectNumbers,
    oldWrites: [...oldWrites.values()].reduce((x, g) => x + g.n, 0),
  };

  for (const f of findings) {
    const law = lawFor(f.id, AUDIT_DEFAULTS[f.id] || f.id);
    f.law = law.text; f.lawSince = law.since; f.lawDeclared = law.declared;
  }
  const rank = { high: 0, med: 1, low: 2 };
  findings.sort((x, y) => rank[x.severity] - rank[y.severity]);

  if (!a.apply) return { apply: false, findings, notes, numbers, generated: now() };

  // Applying: one incident task per finding whose key is not already open, then ONE report.
  const by = requireAuthor(a.by, 'by');
  const openText = open.map(t => String(t.text || ''));
  const filed = [], skipped = [];
  for (const f of findings) {
    const stamp = `[audit:${f.key}]`;
    if (openText.some(x => x.includes(stamp))) { skipped.push(f.key); continue; }
    const cite = f.law + (f.lawSince ? ` (rule recorded ${f.lawSince})` : f.lawDeclared ? '' : ' [engine default — declare your own in rules.json -> laws]');
    try {
      const t = runTaskAdd({
        project: f.project || 'general',
        text: `AUDIT ${f.id}: ${f.what}. Rule: ${cite}. Fix: ${f.fix} ${stamp}`,
        importance: f.severity === 'high' ? 'high' : f.severity === 'med' ? 'med' : 'normal',
        cat: f.id === 'attention-vs-mode' ? 'decision' : 'chore',
        by,
      });
      filed.push({ key: f.key, task: t.task.id });
    } catch { skipped.push(f.key); }
  }
  const lines = [
    ...Object.entries(numbers.attentionShare).map(([p, n]) => `FACT: attention ${days}d: ${p} ${n}/${total} entries (${Math.round((n / total) * 100)}%)`),
    `FACT: closed in ${days}d by category: ${Object.entries(numbers.closedByCat).map(([k, v]) => k + ' ' + v.closed).join(', ') || 'none'}`,
    `NOTE: audit pass ${now()}: ${findings.length} finding(s), ${filed.length} filed, ${skipped.length} already open`,
  ];
  // kind 'audit', not 'note': its own summary must not count as work a card fails to reflect
  // (see BOOKKEEPING_KINDS).
  runReport({ project: 'general', by, text: lines.join('\n'), kind: 'audit' });
  return { apply: true, findings, notes, numbers, filed, skipped, generated: now() };
}
