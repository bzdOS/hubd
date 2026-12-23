#!/usr/bin/env node
/**
 * hubd CLI — the human interface to the hub.
 * Imports the same core functions as the MCP server; never starts an MCP process.
 * Usage: node cli.mjs <cmd>  |  alias hub='node <path>/cli.mjs'
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  HUB, PROJ, JOURNAL_NODE, VERSION, now, parseTs, slugify, sh, cardPath, digestOf, requireAuthor, runSync,
  runCardSet, runReport, runReflect, runGoal, runHolds, runHoldSet, runHoldsRun, runHoldsRunAll, renderHolds, runPromote, runLaw, runLawRetire, lawsLimit, projectLaws, runStatus, runSectionAdd, runTaskAdd, runTaskList, runTaskUpdate, runTaskGet, runTaskPrep, runPrep, runAttemptAdd, ATTEMPT_OUTCOMES,
  runTaskRetag, TASK_CATS, runTaskReview, runCardLink, runClaim, runClaimCheck, runRelease, runInbox, runTrajectory,
  runResourceSet, runResourceList, runResourceGet, runGraph, sectionsConfig, ensureProtocol, harvestPrompt,
  runLint, runAudit, runNext, runAgenda, runRules, runOperatorGet, journalTail, cardLogEntries, journalAppend, activeClaims,
  CONFLICT_RE, runHeartbeat, runPresence, ownerWaiting, runWhereAmI, HUB_GITIGNORE, ensureLocalIgnores,
  trackedNodeLocal, freezeFile, readFreeze, setReadOnly, cardTraceText, sinceToMs, runCardShow, runRoleOff, roleRegistry, runRoleOn,
} from './lib/core.mjs';
import { scaffoldTeam } from './lib/scaffold.mjs';
import { conflictedFiles, resolveQueueConflicts, resolveCardConflicts } from './lib/conflicts.mjs';
import { CARD_ATTRS, CARD_DRIVER, installCardDriver, removeCardDriver } from './lib/cardmerge.mjs';
import { STATE_ATTRS, STATE_DRIVER, installStateDriver, removeStateDriver } from './lib/statemerge.mjs';
import { runUsageAdd, runUsage } from './lib/usage.mjs';
import { runSessionsIngest } from './lib/sessions.mjs';
import { runStats, runPricePull, runPriceMap, runPriceList } from './lib/stats.mjs';
import { runCardsCompact, runCardsMergeSections, runCardsMerge } from './lib/cards.mjs';
import { runRecall } from './lib/recall.mjs';
import { renderPrep } from './lib/prep.mjs';
import { WINDOW_DAYS, journalStamp, watchExec, watchPass } from './lib/watch.mjs';
import { runAbsorb } from './lib/absorb.mjs';
import { writeDemo, demoTarget } from './lib/demo.mjs';
import { runBoard } from './lib/board.mjs';
import { startServer } from './lib/serve.mjs';
import { runDoctor } from './lib/doctor.mjs';
import { runSetup } from './lib/setup.mjs';
import { runHubGc } from './lib/gc.mjs';
import { runSweep, SWEEP_MIN_S } from './lib/sweep.mjs';
import { selfUpdate, selfUpdateTrunk } from './lib/selfupdate.mjs';
import { renderPrompt, templateNames, lineDiff } from './lib/prompts.mjs';
import { runSenseEvents, runSenseVerdict, runSenseBrief, senseConf, senseConfig, loadSenseState, checkBranch, escalationsPath } from './lib/sense.mjs';
import { secretsRoot, setSecret, getSecret, secretPath, listSecrets, removeSecret, auditModes, backupSecret, restoreSecret, verifyBackups, backupDir } from './lib/secrets.mjs';
import { createRoleKey, loadRoleKey } from './lib/keys.mjs';
import { appendWhole, replaceFile } from './lib/base/fs.mjs';
import { queueAck, queueDefer, openBlocksOf, roleWork, assertRole, briefWithQueues, queueSendChecked, queueWait, queueWaitAll, resolveQueueRoot, queueSummaryForBrief, runQueueGc, runQueueRepair, runQueueDedupe, queueLedger, queueList, queueForward, unreadLoad, unreadWhere, subscriberRoles, runNoise } from './lib/queue.mjs';

const __filename = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const cmd = args[0];

/* ── helpers ── */
function pad(s, n) { s = String(s ?? ''); return s.length >= n ? s.slice(0, n - 2) + '… ' : s + ' '.repeat(n - s.length); }
/* Writing to a PIPE is asynchronous in Node, and a pipe buffers 64KB — so process.exit()
 * straight after a large console.log throws away whatever has not drained yet. `hub task
 * list --json` on a real base is ~300KB: redirected to a FILE (a synchronous write) it was
 * whole, but piped into jq it arrived cut mid-token at exactly 65536 bytes, with nothing to
 * tell the reader it had been truncated. Machine-readable output that silently loses its
 * tail is worse than none.
 *
 * The fix belongs on the WRITE, not on the exit: deferring the exit until a drain callback
 * would make every `done()` return to its caller and let the code after it run (it did —
 * `task list --json` then printed the human table right after the JSON). So stdout and
 * stderr are written synchronously here, and exiting stays instantaneous everywhere. */
function writeAllSync(fd, text, strict = false) {
  const buf = Buffer.from(String(text));
  let off = 0;
  while (off < buf.length) {
    try { off += fs.writeSync(fd, buf, off, buf.length - off); }
    catch (e) {
      if (e.code === 'EAGAIN') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); continue; }  // pipe full, slow reader
      // The reader went away — writing more is pointless, not an error. Unless the caller has to
      // know what reached it: hub watch marks an entry seen only once it was written.
      if (e.code === 'EPIPE' && !strict) return;
      throw e;
    }
  }
}
console.log = (...a) => writeAllSync(1, a.join(' ') + '\n');
console.error = (...a) => writeAllSync(2, a.join(' ') + '\n');
console.warn = console.error;
function done(code = 0) {
  if (code === 0) checkFlags();
  process.exit(code);
}
/* Unknown flags are reported on exit; a command that does not exit soon (hub watch --follow)
 * checks them before it settles in, or a typo would run for days unreported. */
function checkFlags() {
  if (knownFlags) {
    const unknowns = [];
    // The command word itself is not a flag of the command, even when it looks like one:
    // `hub --version` printed the version and then exited 1 on "unknown flag: --version".
    for (const a of (COMMANDS.has(cmd) ? args.slice(1) : args)) {
      // Only flag patterns: --foo or -x (single letter). Values like "- starts with"
      // or negative numbers are not flags. Triple-dash --- is also skipped (comments).
      const isFlag = (a.startsWith('--') && a.length > 2) || (/^-[a-zA-Z]$/.test(a));
      if (isFlag && !a.startsWith('---') && !knownFlags.has(a)) {
        unknowns.push(a);
      }
    }
    if (unknowns.length) {
      console.error('Error: unknown flag' + (unknowns.length > 1 ? 's' : '') + ': ' + unknowns.join(', ') +
        '.  Run hub with no arguments for the commands and their flags, or pass text that starts with "-" through --text or stdin.');
      process.exit(1);
    }
  }
}
function die(msg) { console.error('Error: ' + msg); done(1); }

// Known flags for the current command — populated by getFlag/getFlags when they match,
// plus globally-declared flags that any command may use. Truly unknown flags (typos like
// --houurs or --digset) are caught by done() on exit.
let knownFlags = new Set();

// Pre-declare every flag used ANYWHERE in the CLI. Typos won't be here → caught.
// This is broad but safe: the alternative (per-command declaration) is ~25 manual edits
// with the same end result for the bugs that matter — silent misbehavior from typos.
declareFlags(
  '--json', '--apply', '--force', '--private', '--alive', '--here', '--help',
  '--set', '--from-now', '--once', '--all',
  // getFlag/getFlags auto-register their flags on match, but when a flag is absent
  // (not matched), it would be reported as unknown. Pre-declaring prevents that.
  '--hours', '-h', '--days', '--project', '-p', '-i', '-d',
  '--needs', '--resource', '--cat', '--tag', '--assignee', '--by', '--from',
  '--limit', '-n', '--status', '--text', '-m',
  '--replace', '--with', '--as', '--port',
  '--role', '--type', '--address', '--os', '--provider', '--why', '--digest',
  '--agent', '--cwd', '--note', '--seconds', '--tokens-in', '--tokens-out', '--ttl',
  '--model', '--task', '--timeout', '-k', '-q', '-t', '--link', '--cost',
  '--src', '--stale-days', '--addr', '--append', '--append-line',
  '--attr', '--state', '--turn', '--turn-started', '--empty', '--silent', '--exit-reason', '--tasks',
  '--vars', '--out', '--check', '--remove', '--reflect', '--since', '--level', '--promote', '--laws', '--law', '--follow', '--interval', '--exec',
  '--harness', '--scope', '--hub', '--print', '--prompt', '--verify', '--uninstall',
  '--opencode', '--rows', '--omp', '--claude', '--commandcode', '--node', '--db', '--dry', '--group', '--pending',
  '-o', '--lens', '--tried', '--result', '--next', '--covered', '--builds-on', '--artifact', '--of', '--verdict', '--commitment', '--kind', '--ref',
  '--for', '--only-tags', '--skip-tags', '--exclusive', '--new-reader', '--trunk', '--worker', '--holder',
);

function getFlag(name) {
  const i = args.indexOf(name);
  if (i !== -1) knownFlags.add(name);
  /* `--project` is declared for every command, so the unknown-flag check let it through; a command
   * that read only `-p` then wrote `hub report --project relay` into general without a word. */
  if (i === -1 && name === '-p') return getFlag('--project');
  return i !== -1 ? (args[i + 1] ?? true) : null;
}
// repeatable flag: every `--name value` occurrence, plus comma-splitting (so
// `--resource a,b --resource c` → [a,b,c]). For task↔resource links, --link, etc.
function getFlags(name) {
  const out = [];
  for (let i = 0; i < args.length; i++)
    if (args[i] === name && typeof args[i + 1] === 'string') {
      knownFlags.add(name);
      for (const part of String(args[i + 1]).split(',')) { const v = part.trim(); if (v) out.push(v); }
    }
  return out;
}

// Check that no unrecognised --flags remain in args after command processing.
// Boolean flags (--json, --verbose, --apply, etc.) must be pre-declared via
// declareFlags() so they are not reported as unknown.
function declareFlags(...names) { for (const n of names) knownFlags.add(n); }

/* Positional arguments from index `from` on, with every flag and its value skipped wherever
 * they sit. `hub queue send` read its body as args[3] — so `hub queue send hv --from bzdos
 * "text"` delivered a block whose body was the word "--from", `--text "..."` delivered
 * "--text", and each reported success. Measured on three roles and two nodes (task
 * maple-63); two orchestrators had already declared the queue channel unreliable and
 * moved to duplicating everything into the journal, which is the architecture bending around
 * a parser. Flags a command does not know are an error, not a guess: guessing whether an
 * unknown flag takes a value is how a body gets swallowed as one. */
function positionals(from, { values = [], booleans = [] } = {}) {
  const vals = new Set(values), bools = new Set(booleans);
  const out = [];
  for (let i = from; i < args.length; i++) {
    const a = args[i];
    if (a.length > 1 && a.startsWith('-')) {
      // A value flag followed by another flag of this command took that flag as its value:
      // `holds add … --human --by me` wrote the hold with human="--by" and lost the author.
      if (vals.has(a)) {
        const nx = args[i + 1];
        if (nx !== undefined && (vals.has(nx) || bools.has(nx))) throw new Error(`flag ${a} needs a value, but the next word is the flag ${nx}`);
        i++; continue;
      }
      if (bools.has(a)) continue;
      throw new Error(`unknown flag ${a} — known here: ${[...values, ...booleans].join(' ') || '(none)'}. If it is text that starts with "-", pass it through --text or stdin.`);
    }
    out.push(a);
  }
  return out;
}

// Skeleton printed by `hub report` with no input — make structure the default path.
const REPORT_TEMPLATE = [
  '# Session report — one item per line, then pipe back in (heredoc) or pass with -m.',
  '# Each prefix routes into the project card; unprefixed lines become a NOTE.',
  '# Do NOT list files/commits — "what changed" is read from git by `hub brief`.',
  '',
  'DECIDE: <what> | <why>        # → ## Decisions  (repeat for each decision)',
  'FACT:   <reusable fact learned>   # → ## Facts & hypotheses',
  'HYPO:   <belief, not yet proven>  # → ## Facts & hypotheses',
  'COMM:   <what went out / queued>  # → ## Communication',
  'NEXT:   <the single next action>  # → ## Next step (set)',
  'DONE:   <task-ids, comma-sep>     # closes tasks',
  'TASK:   <new task text>           # opens a task',
  'NOTE:   <one-line anything-else>',
  'HANDOFF: <where your work stands, the next step>  # → ## Handoff <you> (set)',
  'VERDICT: accept|reject #<task> [of=<agent>] [ref=<sha>] — <why>  # a head on a piece of work',
  '',
  '# Example:  hub report -p hubd <<\'EOF\'',
  '#   DECIDE: ship docs in the release | npm README drifted',
  '#   FACT: registry JWT expires in minutes',
  '#   NEXT: redeploy vm1 under 0.1.8',
  '#   DONE: 42, 43',
  '#   EOF',
].join('\n');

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
    lines.push(`NOBODY HOLDS (${data.unowned.length} high, no assignee):`);
    for (const t of data.unowned) lines.push(`  #${t.id} [${t.project || '?'}] ${t.ageHours}h  ${(t.text || '').slice(0, 60)}`);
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


/* ── commands ──
 * Every command registers here and runs from the one dispatch at the end of the file, after every
 * declaration in it: a name nobody registered is an error, and `hub --help` lists what is (a test
 * holds the help and the table together). `when` picks a subcommand that has a handler of its own;
 * the handlers of one name are tried in the order they were registered. */
const COMMANDS = new Map();   // name -> [{ when, run }]
function command(names, when, run) {
  if (!run) { run = when; when = null; }
  for (const n of [].concat(names)) {
    if (!COMMANDS.has(n)) COMMANDS.set(n, []);
    COMMANDS.get(n).push({ when, run });
  }
}

/* Until 0.9.4 there was no way to ask hubd its own version, and the omission had a price: the
 * global `hub` on the machine that develops hubd sat nine releases behind for weeks, and reading
 * `npm ls -g` was the only way to find out. A read-only command (see the dispatch), so asking a
 * possibly-wrong install what it is never writes anything.
 *
 * The path is printed with the number because "which version" and "which copy" are one question:
 * a stale global install and a live source checkout are both called `hub`, and they answer
 * differently. Whichever one printed this line is the one your shell has been running. */
command(['version', '--version', '-v'], () => {
  console.log('hubd ' + VERSION);
  console.log('  running:  ' + __filename);
  console.log('  node:     ' + process.version);
  console.log('  hub base: ' + HUB);
  done(0);
});

command('upgrade', () => {
  const r = ensureProtocol(true);
  if (!r.ok) die('could not materialise HUBD.md (protocol source missing?)');
  console.log(r.wrote ? `HUBD.md → v${r.version}` + (r.from ? ` (was v${r.from})` : ' (new)') : `HUBD.md already current (v${r.version})`);
  console.log('  agents read it for hub mechanics; team rules stay in AGENTS.md');
  done(0);
});

/* `hub self-update [<version>|latest] [--prefix <dir>]...` — install a release from its GitHub
 * release: the tarball built from the tag, checked against the release's SHA256SUMS (lib/selfupdate.mjs).
 * Not `upgrade`, which refreshes HUBD.md. */
command('self-update', async () => {
  const usage = 'Usage: hub self-update [<version>|latest] [--prefix <dir>]... [--dry] [--force] [--json]\n' +
    '       hub self-update --trunk [<branch>|<commit>] [--prefix <dir>]... [--dry] [--force] [--json]';
  let pos; try { pos = positionals(1, { values: ['--prefix'], booleans: ['--dry', '--force', '--json', '--trunk'] }); } catch (e) { die(e.message + '\n' + usage); }
  if (pos.length > 1) die(usage);
  const trunk = args.includes('--trunk');
  let r;
  try {
    const o = { prefixes: getFlags('--prefix'), dry: args.includes('--dry'), force: args.includes('--force') };
    r = trunk ? await selfUpdateTrunk({ ref: pos[0] || 'main', ...o }) : await selfUpdate({ version: pos[0] || 'latest', ...o });
  } catch (e) { die(e.message); }
  if (args.includes('--json')) console.log(JSON.stringify(r));
  else {
    console.log(trunk ? `hubd ${r.version} from ${r.url}\n  commit ${r.commit}` : `hubd ${r.version} from ${r.url}\n  sha256 ${r.sha} (as SHA256SUMS lists)`);
    for (const p of r.prefixes) console.log(`  ${p.status.padEnd(13)} ${p.prefix}  ${p.from || 'none'} → ${p.to}${p.error ? '  ' + p.error : ''}`);
    for (const o of r.others || []) console.log(`  ${'second copy'.padEnd(13)} ${o.prefix}  ${o.version}  (a node has one install: remove this copy and point what calls it at the install)`);
  }
  done(r.prefixes.some(p => p.status === 'failed') ? 1 : 0);
});

command('init', () => {
  const pathArg = args.filter(a => !a.startsWith('-'))[1] ?? null;
  const here = args.includes('--here');

  /* `init` scaffolds a TEAM folder, and the folder it means with no argument is your hub, not the
   * directory you happen to stand in. It used to take the cwd, which scattered AGENTS.md, INBOX.md,
   * queues/, specs/ and .gitignore into ~ for a newcomer who ran it from their home, and into
   * somebody's source checkout for a developer who ran it from a repo (this project's own
   * .gitignore carries /queues/ and /INBOX.md entries: the scar of that misroute, papered over, and
   * it happened again while healthchecking 0.9.0). A guard that refused only inside a checkout
   * left every other directory open, so the default moved instead: HUB is where `hub doctor`,
   * `hub serve` and every other command look. A folder you name, or --here for this one, is
   * still scaffolded wherever it is. */
  const targetDir = pathArg ? path.resolve(pathArg) : here ? process.cwd() : HUB;

  if (pathArg && !fs.existsSync(targetDir)) {
    die('Folder not found: ' + targetDir);
  }
  if (!pathArg && !here) fs.mkdirSync(targetDir, { recursive: true });
  console.log('scaffolding a team folder in ' + targetDir + (pathArg || here ? '' : '  (your hub base)'));
  // The team root is the one folder the queues and AGENTS.md are read from, and it is the hub base
  // unless HUBD_TEAM_DIR names another. Said here, because `hub doctor` would otherwise report
  // them missing from a folder this run never touched.
  const teamEnv = process.env.HUBD_TEAM_DIR || process.env.HUBD_QUEUE_DIR;
  if (!pathArg && !here && teamEnv && path.resolve(teamEnv) !== path.resolve(HUB))
    console.log('  note: your team root is ' + teamEnv + ', not the hub base; queues and AGENTS.md are read from there (hub init ' + teamEnv + ')');

  scaffoldTeam(targetDir, { log: (l) => console.log(l) });

  console.log('');
  console.log('Next steps:');
  /* The line is meant to be pasted, so it carries what the agent needs to be the same hub as this
   * shell: an author (without HUBD_AGENT every MCP write is refused or floored to a session
   * suffix), and whichever of HUBD_DIR, HUBD_TEAM_DIR, HUBD_NODE is set here — without them the
   * agent would connect to ~/.hubd, not to the hub just scaffolded. */
  const q = (v) => /^[\w@%+=:,./<>-]+$/.test(v) ? v : "'" + v.replace(/'/g, "'\\''") + "'";
  const envs = ['HUBD_AGENT=dev-<project>', ...['HUBD_DIR', 'HUBD_TEAM_DIR', 'HUBD_NODE']
    .filter(k => process.env[k]).map(k => k + '=' + process.env[k])];
  console.log('  Connect an agent:  claude mcp add --scope user hubd ' + envs.map(e => '--env ' + q(e)).join(' ') + ' -- npx -y @bzdos/hubd');
  console.log('                     (name HUBD_AGENT for the function the agent performs, not the model)');
  console.log('  Or, checked:       hub setup --harness claude|gemini|opencode|omp|dsh --agent dev-<project>');
  console.log('  Check setup:       hub doctor');
  console.log('  Full org template: hubd-company/ in the hubd repository');
  done(0);
});

command('doctor', () => done(runDoctor() ? 1 : 0));

/* hubd into a harness's MCP config, tried before it is written (lib/setup.mjs). The author is the
 * owner's to name, so it is asked for and never made up: on a terminal the command asks, anywhere
 * else it refuses without one. It writes no hub, so it is on the read-only list of the dispatch. */
command('setup', () => {
  const modes = ['--print', '--prompt', '--verify', '--check', '--uninstall'].filter(f => args.includes(f));
  if (modes.length > 1) die('hub setup: ' + modes.join(' and ') + ' are different runs; give one');
  const harness = getFlag('--harness'), scope = getFlag('--scope'), hub = getFlag('--hub');
  let agent = getFlag('--agent');
  for (const [f, v] of [['--harness', harness], ['--scope', scope], ['--hub', hub], ['--agent', agent]])
    if (v === true || (typeof v === 'string' && v.startsWith('--'))) die(`hub setup: ${f} needs a value`);
  if (!harness) die('hub setup: --harness claude|gemini|opencode|omp|dsh is required (another harness: --harness <id> --prompt)');
  const mode = modes.length ? modes[0].slice(2) : 'install';
  const go = (a) => runSetup({ harness, agent: a, scope: scope || 'user', hub: hub ? path.resolve(hub) : null, mode })
    .then(code => done(code), e => die(e && e.message ? e.message : String(e)));
  if (agent || mode === 'check' || mode === 'uninstall') return go(agent);
  if (!process.stdin.isTTY) die('hub setup: --agent <name> is required: the name this agent signs its work with, ' +
    'for the function it performs (dev-shop, reviewer-api). It is the owner\'s choice, so hub setup does not make one up.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  rl.question('Name this agent signs its work with, for the function it performs (e.g. dev-shop): ', (a) => { rl.close(); go(a.trim()); });
});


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
  P('UNASSIGNED', r.unassigned, x => `#${x.id} [${x.project}] ${x.importance || ''}${x.awaitingReview ? ' ⏸review' : ''} — ${x.text}`);
  P('AWAITING CROSS-PROJECT REVIEW', r.awaitingReview || [], x => `#${x.id} [${x.project}] waiting for ${x.waiting.join(', ')} — ${x.text}   (hub task get ${x.id})`);
  P('STALE CLAIMS', r.staleClaims, x => `${x.project}/${x.area} @${x.agent} since ${x.since} (ttl ${x.ttlMin}m, expired)`);
  done(0);
});

command(['plan', 'trajectory'], () => {
  const proj = args[1] && !args[1].startsWith('-') ? args[1] : (getFlag('-p') || null);
  const r = runTrajectory({ project: proj });
  const label = (id) => { const t = r.ready.concat(r.blocked).find(x => String(x.id) === String(id)); return `#${id}${t ? ' ' + (t.text || '').slice(0, 40) : ''}`; };
  console.log(`── TRAJECTORY${proj ? ' · ' + proj : ''} · ${r.generated} ──  open ${r.counts.open} · held ${r.counts.held ?? 0} · review ${r.counts.awaitingReview ?? 0} · owner ${r.counts.ownerOnly ?? 0} · ready ${r.counts.ready} · blocked ${r.counts.blocked} · depth ${r.counts.depth}${r.counts.cyclic ? ' · ⚠cyclic ' + r.counts.cyclic : ''}`);
  if (r.held && r.held.length) console.log('  HELD by the owner (not ready): ' + r.held.map(x => '#' + x.id).slice(0, 12).join(', '));
  if (r.ownerOnly && r.ownerOnly.length) console.log('  OWNER ONLY (not agent work): ' + r.ownerOnly.map(x => '#' + x.id).slice(0, 12).join(', '));
  if (r.awaitingReview && r.awaitingReview.length) console.log('  AWAITING CROSS-PROJECT REVIEW (not ready; hub task get <id> says who rules): ' + r.awaitingReview.map(x => '#' + x.id).slice(0, 12).join(', '));
  console.log(`\nREADY NOW (${r.ready.length}):`);
  for (const t of r.ready) console.log(`  #${t.id} [${t.project}] ${t.importance === 'high' ? '! ' : ''}${(t.text || '').slice(0, 70)}`);
  if (r.goal) console.log(r.goal.done ? `\nGOAL #${r.goal.id}: done` : `\nGOAL #${r.goal.id}: ${r.goal.open} open on the way` +
    (r.goal.ready.length ? `; ready now: ${r.goal.ready.map(id => '#' + id).join(' ')}` : '; nothing of it is ready') +
    (r.goal.path.length > 1 ? `\n  path: ${r.goal.path.map(id => '#' + id).join(' → ')}` : ''));
  if (r.criticalPath.length) console.log(`\nCRITICAL PATH (${r.criticalPath.length}): ` + r.criticalPath.map(id => '#' + id).join(' → '));
  if (r.layers.length > 1) { console.log('\nUNLOCK ORDER (topo layers):'); r.layers.forEach((l, i) => console.log(`  L${i}: ${l.map(id => '#' + id).join(' ')}`)); }
  if (r.blocked.length) { console.log(`\nBLOCKED (${r.blocked.length}):`); for (const b of r.blocked) console.log(`  #${b.id} ← waiting on ${b.waitingOn.map(id => '#' + id).join(',')} — ${(b.text || '').slice(0, 50)}`); }
  if (r.cycles.length) console.log(`\n⚠ CYCLES (fix these deps): ${r.cycles.map(id => '#' + id).join(' ')}`);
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

// A card write's entry carries what it left the card at (cardTrace); a one-line render says it.
function traced(e) { return e.card && Array.isArray(e.card.sections) ? ` [${cardTraceText(e.card)}]` : ''; }

/* The text line stays as it is: scripts match it with a pattern (`<ts> [<project>/<agent>] <kind>: `),
 * and an addressee put into it would break them on the very entries they look for. `to` and every
 * other field are in --json. */
command('log', () => {
  const flag = (n) => { const v = getFlag(n); if (v === true) die(`${n} needs a value`); return v; };
  // -p/--project names the project as every other command takes it. It used to be read only as the
  // first word, so `hub log -p mrgd` printed every project's journal under a question about one.
  const pos = args[1] && !args[1].startsWith('-') ? args[1] : null, pf = flag('-p');
  if (pos && pf && pos !== pf) die(`log: the project is "${pos}" or "${pf}", not both`);
  const proj = pos || pf || null;
  const since = flag('--since'), agent = flag('--agent'), to = flag('--to');
  // --kind/--verdict/--ref ask by field: a gate asks "did the head accept this commit" without
  // reading the line a person reads (it grepped "decision: ACCEPT <sha>" until 0.9.93).
  const kind = flag('--kind'), verdict = flag('--verdict'), ref = flag('--ref');
  if (verdict != null && !['accept', 'reject'].includes(verdict)) die(`--verdict: "${verdict}" is not accept or reject`);
  const byField = kind != null || verdict != null || ref != null;
  // A window is read whole unless -n caps it too: a sensor asking for the last three hours wants
  // all of them, and a count it has to guess is how a busy hour gets cut.
  const nArg = flag('-n');
  const n = nArg != null ? parseInt(nArg) : since != null ? Infinity : 20;
  if (!(n > 0)) die(`-n: "${nArg}" is not a count above 0`);
  let sinceMs = null;
  if (since != null) { try { sinceMs = sinceToMs(since); } catch (e) { die(e.message); } }
  // the card log rides along (task 387): a card's writes left the journal, not the log a person reads
  const merged = [...journalTail(proj, Infinity, { sinceMs, agent, to, kind, verdict, ref }),
    ...(to || byField ? [] : cardLogEntries(proj, { sinceMs: sinceMs ?? -Infinity, agent }))]
    .sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : 0));
  const entries = Number.isFinite(n) ? merged.slice(-n) : merged;
  // --json: the entries as-is. Scripts were regex-parsing the text line and losing
  // everything a one-line render drops (fleet head_sense.py, 2026-09-27).
  if (args.includes('--json')) { console.log(JSON.stringify(entries)); done(0); }
  for (const e of entries) {
    console.log(`${e.ts} [${e.project}/${e.agent}] ${e.kind}: ${e.text}${traced(e)}`);
  }
  done(0);
});

/* hub watch: the journal's new entries, each once, to a named cursor (lib/watch.mjs says why a
 * byte offset cannot do this on a synced hub). One pass and exit, or --follow. */
command('watch', () => {
  const usage = 'Usage: hub watch --as <name> [-p <project>] [--since 1h|<time>] [--follow [--interval <s>]] [--private] [--json | --exec <command>]';
  const flag = (n) => { const v = getFlag(n); if (v === true) die(`${n} needs a value\n${usage}`); return v; };
  const name = flag('--as') || process.env.HUBD_SUBSCRIBER;
  if (!name) die('hub watch needs a cursor name: --as <name> (or HUBD_SUBSCRIBER). The same name on the next run goes on where this one stopped.\n' + usage);
  const project = flag('--project') ?? flag('-p');
  const since = flag('--since');
  const exec = flag('--exec');
  const json = args.includes('--json'), follow = args.includes('--follow'), includePrivate = args.includes('--private');
  if (exec != null && json) die('--exec hands each entry to the command as one JSON line on stdin; --json has nothing to shape');
  const iv = flag('--interval');
  const interval = iv == null ? 5 : Number(iv);
  if (!(interval > 0)) die(`--interval: "${iv}" is not a number of seconds above 0`);
  if (iv != null && !follow) die('--interval paces --follow; one pass has nothing to pace');
  const line = (e) => json ? JSON.stringify(e) : `${e.ts} [${e.project}/${e.agent}] ${e.kind}${e.to ? ' → ' + e.to : ''}: ${e.text}${traced(e)}`;
  const emit = (e) => writeAllSync(1, line(e) + '\n', true);
  const memo = {};
  const created = (r) => {
    if (r.created) console.error(since
      ? `watch ${r.name}: a new cursor, from ${r.from} (at most ${WINDOW_DAYS} days back)`
      : `watch ${r.name}: a new cursor; entries written from now on are shown. --since 1h on a new cursor starts earlier.`);
  };
  // A pass to stdout is synchronous, so a handled signal lands between passes, after the pass
  // marked what it wrote. Unhandled, it would end the process mid-pass and the next run would show
  // those again. An --exec pass awaits each command, so the signal lands inside it: it stops the
  // pass after the command in flight, and the process ends once the pass has saved the cursor.
  let inPass = false, stopping = false;
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { if (!inPass) process.exit(0); stopping = true; });
  let failing = null;
  const pass = async (first) => {
    const a = { name, project, since: first ? since : null, includePrivate, memo };
    let r;
    inPass = true;
    try { r = exec != null ? await watchExec({ ...a, cmd: exec, stop: () => stopping }) : watchPass({ ...a, emit }); }
    catch (e) {
      if (e.code === 'EPIPE') process.exit(0);
      // a second watch on this cursor holds it: --follow tries again on the next tick
      if (follow && !first && /hub busy/.test(e.message)) { inPass = false; return false; }
      die(e.message);
    }
    inPass = false;
    created(r);
    if (r.failed) {
      const f = r.failed;
      const msg = `watch ${r.name}: the command ${f.why} on the entry of ${f.ts} [${f.project}/${f.agent}]; it and the entries after it are handed over again`;
      if (!follow) { console.error(msg + ' on the next run'); done(1); }
      if (!failing) console.error(msg + ` every ${interval} s until it exits 0`);
      failing = failing || { since: Date.now(), tries: 0 };
      failing.tries++;
    } else if (failing) {
      console.error(`watch ${r.name}: the command exits 0 again, after ${failing.tries} failed attempt(s)`);
      failing = null;
    }
    if (stopping) process.exit(0);
    return !r.failed;
  };
  if (!follow) { pass(true).then(() => done(0)); return; }
  checkFlags();
  // A pass reads every journal file in the window, so a follower passes again only when one of
  // them changed, or when the last pass left an entry the command did not take.
  let stamp = journalStamp();
  const tick = async (first) => {
    const now = journalStamp();
    if (first || now !== stamp || failing) { stamp = now; if (!(await pass(first)) && !failing) stamp = ''; }
    setTimeout(() => tick(false), interval * 1000);
  };
  tick(true);
});

/* hub reactions: the rules of <hub>/reactions.json (lib/reactions.mjs) — which can run, who holds
 * each on this node, how each last went. `run` makes one pass now, as the MCP server's tick does. */
command('reactions', async () => {
  const { reactionsStatus, reactionsTick, releaseLeases } = await import('./lib/reactions.mjs');
  const json = args.includes('--json');
  if (args[1] === 'run') {
    const rows = await reactionsTick({ holder: 'cli' });
    releaseLeases();
    if (json) { console.log(JSON.stringify(rows)); done(rows.some(r => r.outcome === 'failed' || r.outcome === 'invalid') ? 1 : 0); }
    if (!rows.length) console.log('no reactions declared (' + reactionsStatus().file + ')');
    for (const r of rows) console.log(`${r.id}: ${r.outcome}${r.detail ? ' - ' + r.detail : ''}`);
    done(rows.some(r => r.outcome === 'failed' || r.outcome === 'invalid') ? 1 : 0);
  }
  if (args[1] && !args[1].startsWith('-')) die('Usage: hub reactions [run] [--json]');
  const st = reactionsStatus();
  if (json) { console.log(JSON.stringify(st)); done(0); }
  if (!st.exists) { console.log(`no reactions declared. Put rules in ${st.file} (see docs/recipes.md, "Reactions").`); done(0); }
  for (const p of st.problems) console.log(`! ${p}`);
  for (const r of st.rules) {
    const trig = r.trigger.every ? `every ${r.trigger.every}` : 'on ' + Object.entries(r.trigger.on).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`${r.id}  ${trig}  run ${r.run}  by ${r.by || '?'}`);
    if (r.problem) { console.log(`  REFUSED: ${r.problem}`); continue; }
    console.log(`  lease: ${r.lease ? `pid ${r.lease.pid} until ${r.lease.until}${r.lease.alive ? '' : ' (free)'}` : 'nobody yet'}` +
      `   last: ${r.last || 'never'}${r.outcome ? ' ' + r.outcome : ''}${r.failing ? `   failing: ${r.failing}` : ''}`);
  }
  done(st.problems.length || st.rules.some(r => r.problem) ? 1 : 0);
});

command('report', () => {
  const pf = getFlag('-p');
  const proj = (typeof pf === 'string') ? pf : 'general';
  const kind = getFlag('-k') || 'note';
  const agent = authorOrDie('--agent');
  let text = (args[1] && !args[1].startsWith('-')) ? args[1] : getFlag('-m');
  if ((!text || text === true) && !process.stdin.isTTY) {           // batch piped via stdin (heredoc)
    try { text = fs.readFileSync(0, 'utf8'); } catch {}
  }
  // --reflect: the turn's reflection as fields, inline JSON (when it starts with `{`) or a file.
  const rfArg = getFlag('--reflect');
  if (rfArg === true) die('--reflect needs a value: {"goal": …} or a file holding it');
  let reflect;
  if (rfArg) {
    const inline = rfArg.trimStart().startsWith('{');
    let src = rfArg;
    if (!inline) { try { src = fs.readFileSync(rfArg, 'utf8'); } catch (e) { die(`--reflect ${rfArg}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); } }
    try { reflect = JSON.parse(src); } catch (e) { die(`--reflect${inline ? '' : ' ' + rfArg}: not JSON (${e.message})`); }
  }
  if (typeof text !== 'string') text = '';
  if (!text.trim() && !reflect) {                                    // no input → print the skeleton
    console.log(REPORT_TEMPLATE);
    done(0);
  }
  let r;
  const toArg = getFlag('--to');
  if (toArg === true || (typeof toArg === 'string' && toArg.startsWith('-'))) die('--to needs a role: hub report --to <role>[,<role>] …');
  try { r = runReport({ project: proj, agent, text, kind, reflect, ...(toArg ? { to: toArg } : {}), private: args.includes('--private'), force: args.includes('--force') }); }
  catch (e) { die(e.message); }   // a strict refusal is a message to read, not a stack trace
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  const parts = [];
  if (r.nextKept) console.error(`  next step NOT replaced — it is ${r.nextKept.by}'s (${r.nextKept.at || 'undated'}): ${r.nextKept.text}; your NEXT went on the card as a proposal`);
  if (r.nextReplaced) console.error(`  next step replaced — was${r.nextReplaced.by ? ' (' + r.nextReplaced.by + (r.nextReplaced.at ? ', ' + r.nextReplaced.at : '') + ')' : ''}: ${r.nextReplaced.text}`);
  if (r.decisions) parts.push(r.decisions + ' decision' + (r.decisions > 1 ? 's' : ''));
  if (r.facts) parts.push(r.facts + ' fact' + (r.facts > 1 ? 's' : ''));
  if (r.hypos) parts.push(r.hypos + ' hypothesis');
  if (r.comms) parts.push(r.comms + ' comm' + (r.comms > 1 ? 's' : ''));
  if (r.next) parts.push('next set');
  if (r.handoff) parts.push(`handoff → ## ${r.handoff}${r.handoffReplaced ? ' (replaced the one of ' + r.handoffReplaced + ')' : ''}`);
  if (r.done.length) parts.push('closed #' + r.done.join(' #'));
  if (r.doneAlready && r.doneAlready.length) parts.push('already closed #' + r.doneAlready.join(' #'));
  if (r.released) parts.push('released ' + r.released + ' task claim' + (r.released > 1 ? 's' : ''));
  if (r.private) parts.push('PRIVATE (journal.life.jsonl, local only, never synced)');
  if (r.tasks.length) parts.push('new task #' + r.tasks.join(' #'));
  if (r.verdicts) parts.push(r.verdicts.map(v => `${v.verdict} ${v.task != null ? '#' + v.task : 'ref=' + v.ref}${v.branch ? ' branch=' + v.branch : ''}${v.of ? ' of ' + v.of : ''}`).join(', '));
  if (r.note) parts.push('note');
  if (r.reflect) parts.push(`reflection (${r.reflect.level}${r.reflect.source === 'text' ? ', read from the text' : ''})`);
  console.log(`Reported to ${r.project}: ` + (parts.length ? parts.join(', ') : 'nothing recognized — use DECIDE:/FACT:/COMM:/NEXT:/DONE:/HANDOFF:/VERDICT: prefixes (hub report with no input shows the template)'));
  if (r.reflect && r.reflect.problems) console.error('  reflection filed, off the rules: ' + r.reflect.problems.join('; ') + ' (the lists: prompts/meta/fragments/reflect.md)');
  if (r.doneMissed && r.doneMissed.length) {
    const amb = new Map((r.doneAmbiguous || []).map(x => [x.id, x.tasks]));
    console.error('  warning: NOT closed: ' + r.doneMissed.map(id => '#' + id + (amb.has(id) ? ' (several end in it: ' + amb.get(id).join(', ') + ')' : ' (no such task)')).join(', ') +
      ' — check the id with `hub task list`. ' + r.doneForm);
  }
  if (r.doneGround) console.error('  warning: ' + r.doneGround);
  if (r.doneNotYoursNote) console.error('  warning: ' + r.doneNotYoursNote);
  if (r.openBlocksNote) console.error('  ' + r.openBlocksNote);
  if (r.taskNamesExistingNote) console.error('  warning: ' + r.taskNamesExistingNote);
  if (r.doneDefectNote) console.error('  warning: ' + r.doneDefectNote);
  if (r.delivered) console.log(`  delivered to the queue of ${r.delivered.map(x => x.to).join(', ')}${r.routedBlocked ? ' (blocked, no addressee: the head: of your role card)' : ''}`);
  if (r.undeliveredNote) console.error('  warning: ' + r.undeliveredNote);
  const onlyNote = r.note && !r.reflect && !r.decisions && !r.facts && !r.hypos && !r.comms && !r.next && !r.handoff && !r.done.length && !r.tasks.length;
  if (onlyNote) console.error('  hint: a note-only report is usually coordination — "I\'m on it" is a `hub claim`, not a report (see HUBD.md).');
  done(0);
});

command('decide', () => {
  const what = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!what) die('Usage: hub decide "<decision>" --why "<why>" -p <proj>');
  const why = getFlag('--why');
  const pf = getFlag('-p'); const proj = (typeof pf === 'string') ? pf : 'general';
  const r = runReport({ project: proj, by: authorOrDie('--by'), text: `DECIDE: ${what}${typeof why === 'string' ? ' | ' + why : ''}` });
  console.log(`Decided on ${r.project}: +${r.decisions} → ## Decisions`);
  done(0);
});

command('next', () => {
  const what = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!what) die('Usage: hub next "<the one next action>" -p <proj>');
  const pf = getFlag('-p'); const proj = (typeof pf === 'string') ? pf : 'general';
  let r;
  try { r = runReport({ project: proj, by: authorOrDie('--by'), text: `NEXT: ${what}`, force: args.includes('--force') }); }
  catch (e) { die(e.message); }
  console.log(`Next step set on ${r.project}`);
  if (r.nextReplaced) console.error(`  replaced — was${r.nextReplaced.by ? ' (' + r.nextReplaced.by + (r.nextReplaced.at ? ', ' + r.nextReplaced.at : '') + ')' : ''}: ${r.nextReplaced.text}`);
  done(0);
});

command('task', () => {
  const sub = args[1];
  if (sub === 'add') {
    // A flag in the text slot is a misplaced argument, not a task: `hub task add -p x --by y`
    // once filed a task whose text was "-p", and that task is in the append-only log forever.
    let pos;
    try { pos = positionals(2, { values: ['-p', '-i', '-d', '--needs', '--resource', '--cat', '--tag', '--assignee', '--accept', '--by'] }); }
    catch (e) { die(e.message + '\nUsage: hub task add "<text>" -p <proj> [-i high|med] [-d <date>|+Nd] [--needs <ids>] [--resource <slug>] [--cat <cat>] [--tag <t>] [--assignee <who>] [--accept "<command>"] --by <who>'); }
    const text = pos[0];
    if (!text || text.startsWith('-')) die('Text required: hub task add "<text>" -p <proj>');
    if (pos.length > 1) die(`unexpected extra argument ${JSON.stringify(pos[1].slice(0, 40))} — quote the whole text as one argument`);
    const proj = getFlag('-p');
    if (!proj || typeof proj !== 'string') die('Project required: -p <proj>');
    const imp = getFlag('-i');
    const dl = getFlag('-d');
    const needsRaw = getFlag('--needs');
    // a dep may be a bare number (legacy id) or a node-scoped string like "pine-3"
    // (task #194) — normalize pure-numeric strings to numbers (matches historical
    // depends_on shape) and pass anything else through unchanged, instead of
    // dropping it.
    const depends_on = needsRaw ? String(needsRaw).split(',').map(s => s.trim()).filter(Boolean).map(s => { const n = parseInt(s, 10); return String(n) === s ? n : s; }) : [];
    const resources = getFlags('--resource');   // structured link task → resource(s)
    const cat = getFlag('--cat');
    const tags = getFlags('--tag');
    const assignee = getFlag('--assignee');
    const accept = getFlag('--accept');
    let t; try { t = runTaskAdd({ project: proj, text, importance: imp || 'normal', deadline: dl || null, cat: cat || null, tags, assignee: assignee || null, by: authorOrDie('--by'), depends_on, resources,
      ...(typeof accept === 'string' ? { accept } : {}) }); } catch (e) { die(e.message); }
    const moved = cat && !t.task.cat;   // off-enum cat landed in tags — say so, don't swallow it
    console.log(`Task #${t.task.id} added: ${t.task.text}` + (resources.length ? `  [${resources.map(r => '⛬' + r).join(' ')}]` : '')
      + ((t.task.tags || []).length ? `  #${t.task.tags.join(' #')}` : '')
      + (moved ? `  (cat "${cat}" is not one of ${TASK_CATS.join('/')} — kept as a tag)` : ''));
    for (const w of t.warnings || []) console.log('  warning: ' + w);
  } else if (sub === 'done') {
    // bare number or node-scoped string (task #194) — runTaskUpdate compares by String();
    // read past flags in any order, so `hub task done --by x 42` closes 42, not "--by".
    let pos; try { pos = positionals(2, { values: ['--by', '--why'], booleans: ['--force'] }); } catch (e) { die(e.message + '\nUsage: hub task done <id> --why "<what was checked, what it showed>" [--force] --by <you>'); }
    const id = pos[0];
    if (!id) die('Id required: hub task done <id> --why "<what was checked, what it showed>"');
    const why = getFlag('--why');
    let r; try { r = runTaskUpdate({ id, status: 'done', why: typeof why === 'string' ? why : undefined, ...(args.includes('--force') ? { force: true } : {}), by: authorOrDie('--by') }); } catch (e) { die(e.message); }
    console.log(r.noop === 'already-done'
      ? `Task #${id} was already closed${r.closedAt ? ' ' + r.closedAt : ''} — nothing changed`
      : `Task #${id} closed`);
    if (r.defectBypass) console.error(`  note: a defect closed without ${r.defectBypass.join(', ')}: journaled as a bypass, and hub audit lists it`);
    if (r.released) console.log(`  released ${r.released} claim${r.released > 1 ? 's' : ''} on it`);
    if (r.resourceHint) console.error('  note: ' + r.resourceHint);
  } else if (sub === 'list') {
    const proj = getFlag('-p');
    const st = getFlag('--status');
    const data = runTaskList({ project: proj || undefined, status: (typeof st === 'string') ? st : 'open' });
    if (args.includes('--json')) { console.log(JSON.stringify(data)); done(0); }
    for (const t of data.tasks) {
      const dl = t.deadline ? ` ⏰${t.deadline}` : '';
      const ass = t.assignee ? ` @${t.assignee}` : '';
      const mark = t.importance === 'high' ? '!' : t.importance === 'med' ? '~' : ' ';
      const res = (t.resources && t.resources.length) ? ' ' + t.resources.map(r => '⛬' + r).join(' ') : '';
      const hold = t.review && t.review.held ? ' ⏸review' : '';   // held for cross-project review: not ready work
      console.log(`${mark} #${t.id} [${t.project}]${dl}${ass}${res}${hold} ${t.text}`);
    }
    console.log(`(${data.count} tasks)`);
  } else if (sub === 'get') {
    let pos; try { pos = positionals(2, { booleans: ['--json'] }); } catch (e) { die(e.message + '\nUsage: hub task get <id> [--json]'); }
    const id = pos[0];
    if (!id) die('Id required: hub task get <id>');
    const r = runTaskGet({ id });
    const t = r.task;
    if (args.includes('--json')) {
      console.log(JSON.stringify(r)); done(0);   // the whole answer of hub_task_get
    }
    console.log(`#${t.id} [${t.project}] ${t.status}${t.importance ? ' · ' + t.importance : ''}${t.deadline ? ' · ⏰' + t.deadline : ''}${t.assignee ? ' · @' + t.assignee : ''}`);
    console.log(t.text);
    if (t.cat || (t.tags || []).length) console.log(`cat: ${t.cat || '—'}${(t.tags || []).length ? '   tags: #' + t.tags.join(' #') : ''}`);
    if ((t.resources || []).length) console.log('resources: ' + t.resources.map(x => '⛬' + x).join(' '));
    if (r.review) printReview(r.review);
    if (t.prep) for (const l of renderPrep(t.prep, r.prep && r.prep.state)) console.log(l);
    if (t.note) console.log('note: ' + t.note);
    console.log(`created ${t.created || '?'} by ${t.by || '?'}${t.done ? ' · closed ' + t.done : ''}`);
    if (t.done && t.why) console.log(`why closed: ${t.why}`);
    if (t.previousText) console.log(`text before the last replacement:\n${t.previousText}`);
    if (r.holding && r.holding.length) {
      console.log(`held by (${r.holding.length} open):`);
      for (const x of r.holding) console.log(`  #${x.id} ${x.assignee ? '@' + x.assignee : 'NOBODY'} · last moved ${x.lastMoved || 'never'} · ${x.text}`);
    }
    for (const [label, rows] of [['blocked by', r.holding && r.holding.length ? r.blockedBy.filter(x => x.status !== 'open') : r.blockedBy], ['blocks', r.blocks]]) {
      if (rows.length) console.log(`${label}: ` + rows.map(x => `#${x.id} (${x.status})`).join(', '));
    }
    if (r.standing) printThread(r);
  } else if (sub === 'prep') {
    /* The prep of one task, as hub_task_prep writes it. --step, --file and --trap repeat, one value
     * each and taken whole: a step is a sentence, and splitting it at its commas (as the list flags
     * do) would make three steps of one. */
    const PU = 'Usage: hub task prep <id> --step "<action>" [--step …] --check "<command>" [--file <path>]… [--trap "<text>"]… [--by <role>] [--json]';
    let pos; try { pos = positionals(2, { values: ['--step', '--file', '--check', '--trap', '--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + PU); }
    if (!pos[0]) die(PU);
    const each = (name) => { const out = []; for (let i = 2; i < args.length; i++) if (args[i] === name && typeof args[i + 1] === 'string') { knownFlags.add(name); out.push(args[++i]); } return out; };
    const check = getFlag('--check');
    let r;
    try { r = runTaskPrep({ id: pos[0], steps: each('--step'), files: each('--file'), traps: each('--trap'), check: typeof check === 'string' ? check : '', by: getFlag('--by') || process.env.HUBD_AGENT || null }); }
    catch (e) { die(e.message + '\n' + PU); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(`prepared #${r.id} [${r.project}]` + (r.was !== 'none' ? ` (was ${r.was})` : ''));
    for (const l of renderPrep(r.prep)) console.log(l);
    if (r.hint) console.log(r.hint);
  } else if (sub === 'update') {
    // One task's fields, as hub_task_update sets them. Reassigning had no verb outside MCP, while
    // lint told the reader to run exactly this to move work off a role nobody runs.
    const UU = 'Usage: hub task update <id> [--assignee <role>] [-p <project>] [-i high|med|normal] [-d <date>|+Nd] [--text "<text>" [--replace]] [--resource <slug[,slug]>] [--status open|done --why "<ground>"] [--needs <ids>] [--accept "<command>"|""] --by <you>';
    let pos; try { pos = positionals(2, { values: ['--assignee', '-p', '--project', '-i', '-d', '--text', '--status', '--why', '--needs', '--accept', '--resource', '--by'], booleans: ['--replace', '--force'] }); } catch (e) { die(e.message + '\n' + UU); }
    const id = pos[0];
    if (!id) die(UU);
    const str = (f) => { const v = getFlag(f); return typeof v === 'string' ? v : undefined; };
    const needs = str('--needs');
    const patch = { assignee: str('--assignee'), project: str('-p') ?? str('--project'), importance: str('-i'), deadline: str('-d'), text: str('--text'), status: str('--status'),
      depends_on: needs != null ? needs.split(',').map(s => s.trim()).filter(Boolean).map(s => { const n = parseInt(s, 10); return String(n) === s ? n : s; }) : undefined,
      accept: str('--accept'),
      // the whole set of resources the task touches, replaced: a text or resource change is read again for cross-project review
      resources: args.includes('--resource') ? getFlags('--resource') : undefined };
    if (Object.values(patch).every(v => v == null)) die('nothing to change\n' + UU);
    let r; try { r = runTaskUpdate({ id, ...patch, ...(args.includes('--replace') ? { replace: true } : {}), ...(args.includes('--force') ? { force: true } : {}), why: str('--why'), by: authorOrDie('--by') }); } catch (e) { die(e.message); }
    const t = r.task || {};
    console.log(`Task #${id} updated` + (patch.assignee != null ? ` → @${t.assignee || patch.assignee}` : ''));
    for (const w of r.warnings || []) console.log('  warning: ' + w);
  } else if (sub === 'review') {
    const RU = 'Usage: hub task review <id> agree|object "<what the analysis of your own code showed>" [--worker <a worker of your project>] [--project <slug>, an owner role only] --by <the head of your project>';
    let pos; try { pos = positionals(2, { values: ['--worker', '--project', '-p', '--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + RU); }
    const [id, verdict, ...rest] = pos;
    if (!id || !verdict) die(RU);
    if (rest.length > 1) die(`unexpected extra argument ${JSON.stringify(rest[1].slice(0, 40))} — quote the whole text as one argument\n${RU}`);
    const wk = getFlag('--worker'), pj = getFlag('--project') || getFlag('-p');
    let r; try { r = runTaskReview({ id, verdict, text: rest[0], worker: typeof wk === 'string' ? wk : undefined, project: typeof pj === 'string' ? pj : undefined, by: authorOrDie('--by') }); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(`Task #${r.id}: ${r.project} ${r.verdict}${r.worker ? ` (analysis by ${r.worker})` : ''}` + (r.held ? ` — still held, waiting for ${r.waiting.join(', ')}` : ' — released: every project it touches has agreed'));
    if (r.note) console.log('  note: ' + r.note);
    if (r.verdict === 'object') console.log('  the hold stays; the author sees the objection in hub task get, and amends the task, or the head rules agree after talking it through');
  } else if (sub === 'retag') {
    const apply = args.includes('--apply');
    const r = runTaskRetag({ apply, by: apply ? authorOrDie('--by') : undefined });
    if (!r.count) { console.log(`Categories are clean: every cat is one of ${TASK_CATS.join('/')}`); done(0); }
    for (const x of r.tasks) console.log(`  #${x.id} [${x.project}] cat "${x.cat}" → tag #${x.tag}`);
    console.log(apply
      ? `Moved ${r.moved}/${r.count} off-enum categories into tags${r.failed.length ? ' (failed: #' + r.failed.join(' #') + ')' : ''}`
      : `${r.count} task(s) carry an off-enum cat. Re-run with --apply --by <you> to move them into tags (append-only, nothing is rewritten).`);
  } else {
    die('task subcommands: add, get, update, done, list, review, retag');
  }
  done(0);
});

/* A task's cross-project review as `hub task get` prints it: who ruled, who still must, and with what command. */
function printReview(rv) {
  console.log(rv.exempt ? 'review: ' + rv.note
    : rv.held ? `review: HELD — not startable or closable until every project below has agreed (since ${rv.since || '?'})`
    : 'review: released — every project it touches has agreed');
  for (const p of rv.projects) {
    const touch = (p.touches || []).length ? `  touches ${p.touches.join('; ')}` : '';
    const who = p.status === 'pending' ? `waiting for ${p.heads.length ? 'head ' + p.heads.join(' or ') : 'a head (none live)'}`
      : `${p.by}${p.worker ? ' on the analysis of ' + p.worker : p.workerless ? ' (no live worker there)' : ''}${p.owner ? ' (owner role)' : ''}, ${p.at}`;
    console.log(`  ${p.project}: ${p.status.toUpperCase()} — ${who}${touch}`);
    if (p.text) console.log('    ' + p.text.replace(/\n/g, '\n    '));
    if (p.command) console.log('    -> ' + p.command);
  }
  for (const v of rv.stale || []) console.log(`  earlier ruling, no longer counts (${v.note}): ${v.project} ${v.verdict} by ${v.by}, ${v.at}: ${v.text}`);
}

/* A task's thread as `hub task get` prints it: where it stands, then every attempt in order. */
function printThread(r) {
  const s = r.standing;
  const one = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const lens = (x) => x.lens ? ` [${x.lens}]` : '';  // a commit-only attempt has none
  console.log(`\nthread: ${s.attempts} attempt${s.attempts === 1 ? '' : 's'}, ${s.authors} ${s.authors === 1 ? 'person' : 'people'}  (${r.attemptsNote})`);
  for (const c of s.claims) console.log(`  ${c.outcome} ${c.id}${lens(c)} ${c.status}` + (c.missing ? ` — needs ${c.missing.join(', ')}` : '') + (c.reviewers.length ? ` — reviewed by ${c.reviewers.join(', ')}` : ''));
  for (const l of s.leads) console.log(`  lead ${l.id}${lens(l)} next: ${one(l.next)}`);
  for (const d of s.dead) console.log(`  dead ${d.id}${lens(d)} ${one(d.why)}`);
  for (const c of s.covered) console.log(`  covered ${c.id}: ${one(c.covered)}`);
  for (const a of r.attempts) {
    const head = a.outcome === 'review' ? `review of ${a.of}: ${a.check} ${a.verdict}` : a.outcome + lens(a);
    console.log(`\n#${a.id} ${head} — ${a.by}, ${a.ts}` + ((a.builds_on || []).length ? `  (builds on ${a.builds_on.join(', ')})` : ''));
    for (const k of ['tried', 'result', 'why', 'next', 'covered', 'commitment']) if (a[k]) console.log(`  ${k}: ${String(a[k]).replace(/\n/g, '\n    ')}`);
    for (const x of a.artifacts || []) console.log(`  artifact: ${x}`);
  }
}

/* `hub attempt <task> -o <outcome> --lens "<approach>" ... --by <you>` — what was tried on a task and
 * what came of it, so the next agent on it starts from there (hub_attempt; docs/commons.md). */
command('attempt', () => {
  const AU = `Usage: hub attempt <task> -o ${ATTEMPT_OUTCOMES.join('|')} --lens "<approach>" [--tried "..."] [--result "..."] ` +
    `[--why "..."] [--next "..."] [--covered "..."] [--builds-on <ids>] [--artifact <url>] [--commitment <sha256>] ` +
    `[--of <attempt> --check reproduce|novelty|criterion --verdict pass|fail] --by <you>`;
  const V = ['-o', '--lens', '--tried', '--result', '--why', '--next', '--covered', '--builds-on', '--artifact',
    '--commitment', '--of', '--check', '--verdict', '--by'];
  let pos; try { pos = positionals(1, { values: V, booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + AU); }
  if (!pos[0]) die(AU);
  if (pos.length > 1) die(`unexpected extra argument ${JSON.stringify(pos[1].slice(0, 40))} — quote each text as one argument.\n${AU}`);
  const str = (f) => { const v = getFlag(f); return typeof v === 'string' ? v : undefined; };
  let r;
  try {
    r = runAttemptAdd({ task: pos[0], outcome: str('-o'), lens: str('--lens'), tried: str('--tried'), result: str('--result'),
      why: str('--why'), next: str('--next'), covered: str('--covered'), builds_on: getFlags('--builds-on'), artifacts: getFlags('--artifact'),
      commitment: str('--commitment'), of: str('--of'), check: str('--check'), verdict: str('--verdict'), by: authorOrDie('--by') });
  } catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  console.log(`Attempt #${r.id} on #${r.task}: ${r.outcome}` + (r.claim ? ` — ${r.claim.id} ${r.claim.status}${r.claim.missing ? ', needs ' + r.claim.missing.join(', ') : ''}` : ''));
  done(0);
});

/* `hub claim check <path>` — is this file inside somebody's live claim? Exit 0 when free (or the
 * claim is your own, with --agent), exit 1 with one line per holder when it is not. Meant for an
 * editor hook that runs before a write, so the warning arrives BEFORE the edit; the claim stays
 * soft by constitution, so a hook should inform, not block. */
command('claim', () => args[1] === 'check', () => {
  const target = args[2] && !args[2].startsWith('-') ? args[2] : null;
  if (!target) die('Usage: hub claim check <path> [-p <proj>] [--agent <you>]');
  const pf = getFlag('-p'), af = getFlag('--agent');
  let r;
  try { r = runClaimCheck({ path: target, project: typeof pf === 'string' ? pf : undefined, agent: typeof af === 'string' ? af : (process.env.HUBD_AGENT || undefined) }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(r.holders.length ? 1 : 0); }
  if (!r.project) { console.log(`free (no project resolves for ${target})`); done(0); }
  for (const h of r.holders) console.log(`${h.area} — ${h.agent} since ${h.since}${h.note ? ' (' + h.note + ')' : ''}`);
  if (r.holders.length) { console.error(`  ${r.rel} is inside ${r.holders.length} live claim(s) on ${r.project} — coordinate before editing (soft lock, not enforced)`); done(1); }
  console.log(`free — ${r.rel}` + (r.mine.length ? ` (your own claim: ${r.mine.map(m => m.area).join(', ')})` : '') + (r.unmatchable.length ? `; ${r.unmatchable.length} prose claim(s) on ${r.project} could not be matched: ${r.unmatchable.map(u => u.agent).join(', ')}` : ''));
  done(0);
});

command('claim', () => args.includes('--task'), () => {
  // Starting a task from a role's work queue: the claim is on task:<id>, the project is the task's.
  const task = getFlag('--task');
  if (typeof task !== 'string') die('Usage: hub claim --task <id> [-t min] [--note "<why>"] [--exclusive] --agent <you>');
  const ttl = parseInt(getFlag('-t') || '240');
  const note = getFlag('--note');
  const res = runClaim({ task, agent: authorOrDie('--agent'), ttlMin: ttl, note: typeof note === 'string' ? note : undefined,
    exclusive: args.includes('--exclusive') });
  if (res.refused) die(res.error);
  if (args.includes('--json')) { console.log(JSON.stringify(res)); done(0); }
  if (res.warning) console.warn('⚠  ' + res.warning);
  console.log(`Started #${task}: ${res.claim.id} (until ${new Date(parseTs(res.claim.since).getTime() + ttl * 60000).toISOString().slice(0, 16).replace('T', ' ')})`);
  done(0);
});

command('claim', () => {
  const CU = 'Usage: hub claim <proj> <area> [-t min] [--note "<why>"] [--exclusive] --agent <you>   |   hub claim --task <id> [--exclusive] --agent <you>   |   hub claim check <path> [-p <proj>]';
  let pos;
  try { pos = positionals(1, { values: ['-t', '--agent', '--note'], booleans: ['--exclusive', '--json'] }); } catch (e) { die(e.message + '\n' + CU); }
  const [proj, area] = pos;
  if (!proj || !area) die(CU);
  if (pos.length > 2) die(`unexpected extra argument ${JSON.stringify(pos[2].slice(0, 40))} — quote the area as one argument.\n${CU}`);
  const ttl = parseInt(getFlag('-t') || '240');
  const agent = authorOrDie('--agent');
  const note = getFlag('--note');
  const res = runClaim({ project: proj, area, agent, ttlMin: ttl, note: typeof note === 'string' ? note : undefined,
    exclusive: args.includes('--exclusive') });
  if (res.refused) die(res.error);
  if (args.includes('--json')) { console.log(JSON.stringify(res)); done(0); }
  if (res.warning) console.warn('⚠  ' + res.warning);
  console.log(`Lock: ${res.claim.id}` + (res.matchable ? '' : '  (prose area — `hub claim check` cannot match files against it; a glob would)'));
  done(0);
});

command('release', () => {
  const id = args[1] && !args[1].startsWith('-') ? args[1] : null;
  const task = getFlag('--task');
  if (!id && typeof task !== 'string') die('Usage: hub release <id>   |   hub release --task <id> --agent <you>');
  const res = id ? runRelease({ id }) : runRelease({ task, agent: authorOrDie('--agent') });
  console.log(`Locks released: ${res.removed}`);
  done(0);
});

command('heartbeat', () => {
  const agent = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!agent) die('Usage: hub heartbeat <agent> [--role <role>] [--status <text>] [--task <id>] [--cwd <path>] [--ttl <min>]\n' +
    '         [--state turn|waiting|exit] [--turn <n>] [--turn-started <ts|now>] [--empty <n>] [--silent <n>] [--exit-reason <text>]');
  const task = getFlag('--task');
  const ttl = getFlag('--ttl');
  const str = (f) => (typeof getFlag(f) === 'string' ? getFlag(f) : undefined);
  let res; try { res = runHeartbeat({
    agent, role: str('--role'), status: str('--status'),
    task_id: (typeof task === 'string') ? task : undefined,
    cwd: str('--cwd'),
    ttlMin: (typeof ttl === 'string') ? parseInt(ttl, 10) : undefined,
    state: str('--state'), turn: str('--turn'), turn_started: str('--turn-started'),
    empty_count: str('--empty'), silent_count: str('--silent'), exit_reason: str('--exit-reason'),
  }); } catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(res)); done(0); }
  console.log(`Heartbeat: ${res.agent} -> ${res.presence}`);
  done(0);
});

/* `hub role off|on` — a session the owner switched off stops taking work in one move (see
 * roleOffState in core.mjs): the card says off, its open tasks go to the heir, and every later
 * assignee or queue block addressed to it is refused with the heir's name. */
command('role', () => {
  const sub = args[1], role = args[2] && !args[2].startsWith('-') ? args[2] : null;
  const str = (f) => (typeof getFlag(f) === 'string' ? getFlag(f) : undefined);
  if (sub === 'list') {
    const roles = [...roleRegistry().values()].sort((a, b) => a.role.localeCompare(b.role));
    if (args.includes('--json')) { console.log(JSON.stringify({ roles })); done(0); }
    if (!roles.length) { console.log('(no role cards)'); done(0); }
    for (const r of roles) console.log(`${r.role}  ${r.rank}  ${r.status}${r.project ? '  ' + r.project : ''}${r.head ? '  head ' + r.head : ''}`);
    done(0);
  }
  if (sub === 'off') {
    if (!role) die('Usage: hub role off <role> --heir <role> --why "<the owner\'s word>" [--keep <id,...>] --by <you>');
    const keep = (str('--keep') || '').split(',').map(x => x.trim().replace(/^#/, '')).filter(Boolean);
    let res; try { res = runRoleOff({ role, heir: str('--heir'), why: str('--why'), keep, by: str('--by') }); } catch (e) { die(e.message); }
    if (args.includes('--json')) { console.log(JSON.stringify(res)); done(0); }
    console.log(`role ${res.role} switched off since ${res.since}; heir ${res.heir}`);
    console.log(`  ${res.moved.length} open task(s) handed to ${res.heir}${res.moved.length ? ': #' + res.moved.join(', #') : ''}`);
    if (res.kept.length) console.log(`  kept on ${res.role}: #${res.kept.join(', #')}`);
    done(0);
  }
  if (sub === 'on') {
    if (!role) die('Usage: hub role on <role> --by <you>');
    let res; try { res = runRoleOn({ role, by: str('--by') }); } catch (e) { die(e.message); }
    console.log(`role ${res.role} switched on; its former tasks stay with ${res.was.heir || 'whoever holds them'}`);
    done(0);
  }
  die('Usage: hub role list [--json]  |  hub role off <role> --heir <role> --why "<the owner\'s word>" --by <you>  |  hub role on <role> --by <you>');
});

command('presence', () => {
  const roleFlag = getFlag('--role');
  const data = runPresence({ role: (typeof roleFlag === 'string') ? roleFlag : undefined, aliveOnly: args.includes('--alive') });
  // --json: the same object hub_presence returns. The table truncates names and
  // statuses to 11-18 columns, so fleet tooling read presence/*.json behind the
  // hub's back instead — and re-implemented the cross-node merge doing it.
  if (args.includes('--json')) { console.log(JSON.stringify(data)); done(0); }
  /* Coverage prints even when the agent list is empty, and that is the point: "no presence
   * records" used to be the whole answer on a machine that simply is not where the fleet runs. */
  const cov = (data.coverage || []).map(c => c.self
    ? `${c.node} (here, ${c.agents})`
    : c.snapshot === null ? `${c.node} SILENT`
    : `${c.node} ${c.snapshotAgeMin}m${c.stale ? ' STALE' : ''} (${c.agents})`);
  if (cov.length) console.log('  seen from: ' + cov.join(' · '));
  if (data.note) console.log('  ⚠ ' + data.note);
  if (data.lagNote) console.log('  · ' + data.lagNote);
  if (!data.agents.length) { console.log('(no presence records)'); done(0); }
  for (const p of data.agents) {
    const mark = p.alive ? '●' : '○';
    const where = p.observedOn ? (p.live ? '' : '←' + p.observedOn) : '';
    const ago = (m) => m == null ? '?' : m < 120 ? m + 'm' : m < 2880 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd';
    const also = p.alsoOn && p.alsoOn.length ? '  also seen: ' + p.alsoOn.map(x => `${x.node} ${ago(x.minAgo)} ago`).join(', ') : '';
    // a structured state reads as "<state> <minutes in it>"; the free-text status is the fallback
    const since = p.state_since ? Math.max(0, Math.round((Date.now() - parseTs(p.state_since).getTime()) / 60000)) : null;
    const st = p.off ? 'OFF' : p.state ? p.state + (since != null ? ' ' + since + 'm' : '') : (p.status || '·');
    console.log(`  ${mark} ${pad(p.agent, 18)}${pad(p.role || '·', 11)}${pad(st, 11)}${p.last_seen}  ${where}${also}`);
    if (p.off) console.log(`      switched off since ${p.off.since || '?'}: address ${p.off.heir || 'a live role'}`);
    if (p.elsewhere) console.log(`      ⚠ writes into ${p.elsewhere}, not this hub — same machine, two hubs`);
  }
  console.log(`(${data.agents.length} agents, generated ${data.generated})`);
  done(0);
});

/* `hub card resolve` — the one file in a hub that can conflict, resolved the way a human
 * resolves it. Bullet-list hunks are unioned (two nodes appending facts have not disagreed);
 * prose hunks are left alone and named, because if both sides rewrote a digest, one of them
 * meant to replace the other and choosing would be inventing a decision. Exits non-zero while
 * anything is left, so a script cannot mistake a partial resolution for a finished one. */
/* freeze/unfreeze: the stop-cock for the mesh on THIS node.
 *
 * Every dangerous operation on a hub directory — a purge, a history rewrite, an absorb, a restore —
 * starts with "stop the sync first", and until now that meant remembering which of launchd, cron and
 * two systemd timers this particular node uses, under time pressure. Twice it was not remembered,
 * and a sync mid-operation spread a half-finished state to every peer.
 *
 * Node-local and gitignored on purpose: you freeze the machine you are about to work on. A
 * mesh-wide freeze would have to travel by sync, and unfreezing would then need the sync it just
 * stopped. The marker records who, when and why, because a freeze somebody forgot is itself a
 * silent stall — `hub doctor` reports it, and after six hours calls it a warning. */
/* A role's signing key on this machine (docs/signatures.md, the sign-and-warn step). `init` makes it,
 * readable by this Unix user only; `show` prints its id and the two attributes its role card needs,
 * so the owner can put them there and sign the card. With a key here, the role's privileged task
 * writes are signed; nothing is refused yet. */
command(['key'], () => {
  const sub = args[1];
  const usage = 'Usage: hub key init <role> [--force] | hub key show <role>';
  const pos = positionals(2, { values: [], booleans: ['--force'] });
  const role = pos[0];
  if (!role || !['init', 'show'].includes(sub)) die(usage);
  if (sub === 'init') {
    let k; try { k = createRoleKey(role, { force: args.includes('--force') }); } catch (e) { die(e.message); }
    console.log(`key for ${role}: ${k.keyid}${k.pub.pq ? ' (ed25519 + SLH-DSA)' : ' (ed25519 only: this Node has no SLH-DSA)'}`);
    console.log(`  private: ${k.file} (mode 600, this user only)`);
  }
  const k = loadRoleKey(role);
  if (!k) die(`no key for ${role} on this machine: hub key init ${role}`);
  if (sub === 'show') console.log(`key for ${role}: ${k.keyid}`);
  console.log('  its role card needs the public halves:');
  console.log(`    hub resource set ${role} --attr key_ed=${k.pub.ed}${k.pub.pq ? ` --attr key_pq=${k.pub.pq}` : ''} -m "signing key ${k.keyid}"`);
  done(0);
});

command(['freeze', 'unfreeze'], () => {
  if (cmd === 'unfreeze') {
    const info = readFreeze();
    if (!info) { console.log('Not frozen — mesh-sync on this node is running normally.'); done(0); }
    fs.unlinkSync(freezeFile());
    console.log('Unfrozen. mesh-sync runs again on its next tick' +
      (info.since ? ' (was frozen since ' + info.since + (info.by ? ' by ' + info.by : '') + ')' : '') + '.');
    console.log('Run it once now to catch up:  sh "$(npm root -g)/@bzdos/hubd/scripts/mesh-sync.sh"');
    done(0);
  }
  const pos = positionals(1, { values: ['--by'], booleans: [] });
  const why = pos.join(' ').trim();
  if (!why) die('say why: hub freeze "purging duplicate queue blocks" --by dev-hubd\n' +
    '  the reason is what tells the next person (or the next you) whether it is safe to unfreeze.');
  const by = getFlag('--by') || process.env.HUBD_AGENT || null;
  if (!by) die('--by required (or set HUBD_AGENT): a freeze stops every peer from receiving this node\'s work.');
  requireAuthor(by, '--by');
  const info = readFreeze();
  if (info) {
    console.log('Already frozen since ' + (info.since || '?') + ' by ' + (info.by || '?') + ': ' + (info.why || '?'));
    console.log('Leaving that one in place — hub unfreeze when the work is done.');
    done(0);
  }
  // The marker must stay on this node: ignored (in .git/info/exclude, which never travels, so a
  // .gitignore from before the line existed cannot let it out), and not tracked from an older mistake.
  ensureLocalIgnores();
  const trackedMarker = trackedNodeLocal().includes('.mesh-freeze');
  fs.writeFileSync(freezeFile(), JSON.stringify({ by, why, since: now(), node: JOURNAL_NODE, pid: process.pid }, null, 1) + '\n', 'utf8');
  console.log('Frozen: mesh-sync on this node will skip every run until you unfreeze.');
  console.log('  ' + freezeFile());
  if (trackedMarker) {
    console.log('WARNING: .mesh-freeze is TRACKED in this hub\'s git — a commit made here by hand would carry the freeze');
    console.log('  to every peer. hub doctor says how to untrack it; until then, commit nothing by hand in this directory.');
  }
  console.log('Local writes still work and stay local. Back up before you touch anything:');
  console.log('  tar czf ~/hub-backup-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.tgz -C "' + path.dirname(HUB) + '" "' + path.basename(HUB) + '"');
  console.log('Other writers on this directory are NOT stopped by this — check them too:  hub doctor');
  done(0);
});

// absorb: fold a hub base written in isolation into this one, as a new node. Dry run by default —
// the plan (id map, unread queue blocks, cards kept aside) is the thing to read before --apply.
command('absorb', () => {
  let pos;
  try { pos = positionals(1, { values: ['--as', '--by'], booleans: ['--apply', '--force', '--json'] }); } catch (e) { die(e.message); }
  if (!pos[0]) die('usage: hub absorb <dir> --as <node-label> [--apply --by <you>] [--force] [--json]');
  let r;
  try { r = runAbsorb({ from: pos[0], as: getFlag('--as'), by: getFlag('--by') || process.env.HUBD_AGENT || null, apply: args.includes('--apply'), force: args.includes('--force') }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 1)); done(0); }
  console.log((r.apply ? 'Absorbed ' : 'Would absorb ') + r.from + ' as node ' + r.as + (r.apply ? '' : '  (dry run - add --apply --by <you>)'));
  for (const w of r.warnings) console.log('  WARNING forced past: ' + w);
  console.log('  tasks:    ' + r.tasks.added + ' added in ' + r.tasks.events + ' event(s) from ' + (r.tasks.files.join(', ') || 'no file') +
    (r.apply ? '  -> ' + r.tasksVisible + ' visible after fold' : ''));
  const ids = Object.entries(r.tasks.idMap);
  if (ids.length) console.log('  ids:      ' + ids.slice(0, 6).map(([o, n]) => o + ' -> ' + n).join(', ') + (ids.length > 6 ? ', ... (' + ids.length + ' total, all in the manifest)' : ''));
  console.log('  journal:  ' + r.journal.entries + ' entr(y/ies) from ' + (r.journal.files.join(', ') || 'no file'));
  if (r.usage.entries) console.log('  usage:    ' + r.usage.entries + ' entr(y/ies)');
  if (r.cardLog && r.cardLog.entries) console.log('  card log: ' + r.cardLog.entries + ' entr(y/ies)');
  if (r.malformed) console.log('  malformed lines dropped: ' + r.malformed);
  console.log('  queues:   ' + r.queues.length + ' file(s) kept under absorbed/' + r.as + '/queues/ - never re-delivered');
  for (const u of r.unread) console.log('    UNREAD  ' + u.file + ': ' + u.blocks + ' block(s), ' + u.bytes + ' B' + (u.everRead ? '' : ' (never had a reader here)') + '  -> re-send on purpose if it still matters');
  for (const c of r.cards) console.log('  card      ' + c.slug + ' -> ' + c.kept + (c.kept.startsWith('absorbed/') ? '  (slug exists here; fold the digest by hand)' : ''));
  for (const c of r.resources) console.log('  resource  ' + c.slug + ' -> ' + c.kept);
  if (r.skipped.length) console.log('  not absorbed (node-local or generated): ' + r.skipped.join(', '));
  console.log((r.apply ? 'Wrote ' : 'Would write ') + r.writes.length + ' new file(s); nothing here is rewritten.' +
    (r.apply ? ' Next mesh-sync carries them to every peer. Move the source away so nothing falls back to it.' : ''));
  done(0);
});

// cards compact: bring cards that grew before the cap existed back under it. Dry by default.
command('cards', () => args[1] === 'compact', () => {
  const apply = args.includes('--apply');
  const by = getFlag('--by') || process.env.HUBD_AGENT || null;
  if (apply && !by) die('--by required to apply (or set HUBD_AGENT): the move is journaled.');
  const r = runCardsCompact({ apply, by });
  console.log((apply ? 'Compacted' : 'Would compact') + ' against ' + r.limits.sectionBytes + 'B per section' +
    (apply ? '' : '  (dry run — add --apply --by <you>)'));
  if (!r.cards.length) { console.log('  every card is already inside the limit.'); done(0); }
  for (const c of r.cards) {
    if (c.skipped) { console.log('  skip  ' + c.slug + ': ' + c.skipped); continue; }
    console.log('  ' + c.slug + ': ' + c.before + 'B' + (c.after != null ? ' -> ' + c.after + 'B' : ''));
    for (const s of (c.moved || c.sections)) {
      console.log('      ' + (s.section || '') + ': ' + (s.entries != null
        ? s.entries + ' oldest entr(y/ies), ' + s.bytes + 'B moved to projects/history/' + c.slug + '/'
        : s.bytes + 'B, ' + s.over + 'B over — oldest entries would move to projects/history/' + c.slug + '/'));
    }
  }
  console.log(apply
    ? 'Nothing was deleted: every moved entry is in projects/history/<slug>/, which syncs with the mesh.'
    : 'Nothing written. The overflow would be MOVED to history, never dropped — FACT:/HYPO:/COMM: live only in the card.');
  done(0);
});

// cards merge-sections: fold doubled sections (same heading twice, or one key under two locales)
// into the live one. Dry by default.
command('cards', () => args[1] === 'merge-sections', () => {
  const apply = args.includes('--apply');
  const by = getFlag('--by') || process.env.HUBD_AGENT || null;
  if (apply && !by) die('--by required to apply (or set HUBD_AGENT): the merge is journaled.');
  const r = runCardsMergeSections({ apply, by });
  if (!r.cards.length) { console.log('No card holds a section twice.'); done(0); }
  const what = (i) => i.key ? `${i.key}: ${i.headings.map(h => '## ' + h).join(' + ')}` : `## ${i.heading} x${i.count}`;
  for (const c of r.cards) {
    console.log('  ' + c.slug + ': ' + c.issues.map(what).join('; ') + (c.skipped ? '  — skipped: ' + c.skipped : ''));
    for (const m of (c.merged || [])) console.log('      → ## ' + m.section + ' (' + m.mode + ')');
  }
  console.log(apply
    ? 'Merged. Lists were concatenated in file order; a second next step went to projects/history/<slug>/, never dropped.'
    : 'Nothing written (dry run — add --apply --by <you>). Lists would be concatenated into the section writers reach; a second next step would move to history.');
  done(0);
});

// cards merge: merge two project cards that describe the same project under different slugs.
// Creates an alias b → a in project-aliases.json; archives b.md to projects/history/.
// Dry by default.
command('cards', () => args[1] === 'merge', () => {
  const from = args[2];  // the duplicate slug to fold
  const into = args[3];  // the canonical slug to keep
  if (!from || !into) die('cards merge <duplicate> <canonical> [--apply --by <you>]: folds <duplicate>.md into <canonical>.md');
  const apply = args.includes('--apply');
  const by = getFlag('--by') || process.env.HUBD_AGENT || null;
  if (apply && !by) die('--by required to apply (or set HUBD_AGENT): the merge is journaled.');
  const r = runCardsMerge({ from, into, apply, by });
  console.log(`  ${from}.md → ${into}.md  (alias created${r.aliasExisted ? ' — was already aliased' : ''})`);
  for (const s of r.sections) console.log(`      ${s.heading}: ${s.count} line(s) ${s.moved ? 'moved' : 'in destination already, skipped'}`);
  console.log(r.applied
    ? `Merged. ${from} is now an alias of ${into} and ${from}.md has been archived to projects/history/.`
    : 'Nothing written (dry run — add --apply --by <you>).');
  done(0);
});

command('card', () => args[1] === 'resolve', () => {
  const targets = args.slice(2).filter(a => !a.startsWith('-'));
  const files = targets.length
    ? targets.map(t => (t.includes('/') || t.endsWith('.md') ? path.resolve(t) : cardPath(t)))
    // Cards and resources only: a queue conflict wants block union with theirs appended, which is
    // `hub queue resolve`. Running the card resolver over one would union its LISTS and leave the
    // message blocks alone, which is not a resolution of anything.
    : conflictedFiles().filter(c => c.kind !== 'queue').map(c => c.file);
  if (!files.length) { console.log('No conflicted cards.'); done(0); }
  let left = 0, touched = 0;
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { console.log('  skip  ' + f + ' (unreadable)'); continue; }
    const r = resolveCardConflicts(text);
    if (!r.resolved && !r.unresolved.length) { console.log('  clean ' + path.basename(f)); continue; }
    if (r.resolved) { replaceFile(f, r.text); touched++; }
    console.log('  ' + path.basename(f) + ': ' + r.resolved + ' list hunk(s) unioned' +
      (r.unresolved.length ? ', ' + r.unresolved.length + ' left for you' : ''));
    for (const u of r.unresolved) {
      left++;
      console.log('      still conflicted in "' + u.section + '" (' + u.ours + ' line(s) vs ' + u.theirs + ') - prose, not a list');
    }
  }
  console.log(touched ? 'Rewrote ' + touched + ' card(s). Review, then commit.' : 'Nothing rewritten.');
  if (left) console.log('note: ' + left + ' hunk(s) need a human — hubd will not pick which side replaces the other.');
  done(left ? 1 : 0);
});

/* card show: a card read back, so a script reads a section through hubd rather than cutting it out
 * of the file. One section prints its body alone and exits 1 when the card does not hold it. */
/* `hub card link <project> <rel>:<slug> [<rel>:<slug> ...] --by <you>` — a typed edge on a project card
 * (depends_on:<project> is what the cross-project review reads); the rest of the card is left as it was. */
command('card', () => args[1] === 'link', () => {
  const LU = 'Usage: hub card link <project> <rel>:<slug>[,<slug>] [<rel>:<slug> ...] --by <you> [--json]   (e.g. hub card link relay depends_on:ledger --by <you>)';
  let pos; try { pos = positionals(2, { values: ['--link', '--by'], booleans: ['--json'] }); } catch (e) { die(e.message + '\n' + LU); }
  const [project, ...links] = pos;
  if (!project) die(LU);
  const more = getFlags('--link');
  let r; try { r = runCardLink({ project, link: [...links, ...more], by: authorOrDie('--by') }); } catch (e) { die(e.message + '\n' + LU); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  console.log(r.unchanged ? `${r.project}: already linked, nothing changed`
    : `${r.project}: linked ${r.added.map(x => `${x.rel} → ${x.to}`).join(', ')}  (${r.card})`);
  done(0);
});

command('card', () => args[1] === 'show', () => {
  let pos;
  try { pos = positionals(2, { values: ['--section'], booleans: ['--json'] }); } catch (e) { die(e.message); }
  if (pos.length !== 1) die('Usage: hub card show <slug> [--section <heading|key>] [--json]');
  const section = getFlag('--section');
  if (section === true) die('--section needs a heading, or a section key from hub sections');
  const json = args.includes('--json');
  const r = runCardShow({ project: pos[0], section: section ?? undefined });
  if (section == null) {
    if (json) { console.log(JSON.stringify({ project: r.project, file: r.file, preamble: r.preamble, sections: r.sections })); done(0); }
    process.stdout.write(r.text.endsWith('\n') ? r.text : r.text + '\n');
    done(0);
  }
  if (r.repeated > 1) console.error(`note: ${r.project} holds ${r.repeated} sections "## ${r.heading}"; this is the first — hub cards merge-sections folds them`);
  if (json) console.log(JSON.stringify({ project: r.project, file: r.file, section: r.section, heading: r.heading, body: r.body }));
  else if (r.body !== null) { if (r.body) console.log(r.body); }
  else console.error(`no section "## ${r.heading}" in ${r.file}`);
  done(r.body === null ? 1 : 0);
});

// card merge-driver: merge cards by ## section on this node (hub/lib/cardmerge.mjs says why), and
// the files one node rewrites whole by their time (hub/lib/statemerge.mjs).
command('card', () => args[1] === 'merge-driver', () => {
  const rel = (f) => path.relative(HUB, f);
  const scripts = path.join(path.dirname(__filename), '..', 'scripts');
  try {
    if (args.includes('--remove')) {
      const c = removeCardDriver(HUB), s = removeStateDriver(HUB);
      console.log(c.had ? 'Card merge driver removed from ' + HUB + '; the hub\'s own .gitattributes decides how cards merge here.'
        : 'No card merge driver installed in ' + HUB + '.');
      console.log(s.had ? 'State file merge driver removed from ' + HUB + '; git\'s text merge decides how they merge here.'
        : 'No state file merge driver installed in ' + HUB + '.');
      done(0);
    }
    const drivers = [
      ['Card merge driver', CARD_DRIVER, installCardDriver(HUB, { script: path.join(scripts, 'card-merge.mjs') }), CARD_ATTRS],
      ['State file merge driver', STATE_DRIVER, installStateDriver(HUB, { script: path.join(scripts, 'state-merge.mjs') }), STATE_ATTRS],
    ];
    for (const [what, name, r, attrs] of drivers) {
      console.log(what + (r.was === r.driver ? ' already installed in ' : r.was ? ' repointed in ' : ' installed in ') + HUB);
      for (const a of attrs) console.log('  ' + rel(r.attrFile) + (r.added.includes(a) ? '   + ' : '   has ') + a);
      console.log('  git config           merge.' + name + '.driver = ' + r.driver);
      if (r.was && r.was !== r.driver) console.log('  (was: ' + r.was + ')');
    }
  } catch (e) { die(e.message); }
  console.log('This node only: nothing here travels with the mesh, so run it on every node that syncs.');
  console.log('Different ## sections changed on two nodes now merge cleanly. One section changed on both keeps');
  console.log('both versions under a marker line for a person to review. A snapshot, presence, sense or read-mark');
  console.log('file rewritten on both sides takes the version with the later time. If node or hubd moves, cards');
  console.log('fall back to a union merge and those files to the side git calls ours, until this is run again.');
  done(0);
});

command('card', () => {
  const slug = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!slug) die('Usage: hub card <slug> -m "<digest>"  |  hub card resolve [slug...]');
  const digest = getFlag('-m') || getFlag('--digest');
  // Patch instead of replace: --replace "<old>" --with "<new>" (repeatable, paired in order) and
  // --append-line "<line>" edit only what is named and leave the rest of the digest byte-for-byte.
  const froms = [], tos = [];
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--replace' && typeof args[i + 1] === 'string') froms.push(args[++i]);
    else if (args[i] === '--with' && typeof args[i + 1] === 'string') tos.push(args[++i]);
  }
  if (froms.length !== tos.length) die(`--replace and --with come in pairs (${froms.length} --replace, ${tos.length} --with)`);
  const appendLine = getFlag('--append-line');
  const patching = froms.length || typeof appendLine === 'string';
  if (!patching && (!digest || typeof digest !== 'string')) die('Usage: hub card <slug> -m "<digest>"\n       hub card <slug> --replace "<old>" --with "<new>" [--replace ... --with ...] [--append-line "<line>"]');
  const by = authorOrDie('--by');
  let res;
  try {
    res = runCardSet(patching
      ? { project: slug, by, replace: froms.map((from, i) => ({ from, to: tos[i] })), appendLine: typeof appendLine === 'string' ? appendLine : undefined }
      : { project: slug, digest, by });
  } catch (e) { die(e.message); }
  console.log(`Card ${res.patched ? 'patched' : 'set'}: ${res.project} → ${res.card}`);
  if (res.patched) console.log(res.digest.split('\n').map(l => '  ' + l).join('\n'));
  done(0);
});

command(['resource', 'res'], () => {
  const sub = args[1];
  if (sub === 'set') {
    const slug = args[2] && !args[2].startsWith('-') ? args[2] : null;
    if (!slug) die('Usage: hub resource set <slug> [-m "<note>"] [--type host] [--addr <ip/url>] [--os <o>] [--provider <p>] [--status live] [--link <rel>:<slug> ...] [--attr <key>=<value> ...]');
    const edges = {};                                    // --link rel:slug  (rel = runs_on|depends_on|deploys_to|part_of|exposes|connects|...)
    for (const l of getFlags('--link')) {
      const mm = String(l).match(/^([A-Za-z0-9_-]+)[:=](.+)$/);
      if (mm) (edges[mm[1]] = edges[mm[1]] || []).push(mm[2]);
      else die('--link expects <rel>:<slug>, got: ' + l);
    }
    // --attr key=value, repeatable; not comma-split like --link, a value may hold a comma
    const attrs = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== '--attr') continue;
      const mm = String(args[i + 1] ?? '').match(/^([^=]+)=(.*)$/);
      if (!mm) die('--attr expects <key>=<value> (empty value removes the key), got: ' + (args[i + 1] ?? ''));
      attrs[mm[1]] = mm[2];
    }
    let res; try { res = runResourceSet({
      slug, type: getFlag('--type'), address: getFlag('--addr') || getFlag('--address'),
      os: getFlag('--os'), provider: getFlag('--provider'), status: getFlag('--status'),
      digest: (typeof (getFlag('-m') || getFlag('--digest')) === 'string') ? (getFlag('-m') || getFlag('--digest')) : null,
      edges, attrs, by: authorOrDie('--by'),
    }); } catch (e) { die(e.message); }
    console.log(`Resource set: ${res.resource} → ${res.card}`);
  } else if (sub === 'list') {
    const data = runResourceList({ type: (typeof getFlag('--type') === 'string') ? getFlag('--type') : undefined });
    for (const r of data.resources) console.log(`  ${pad(r.slug, 22)}${pad(r.type, 11)}${pad(r.status || '·', 9)}${r.address || ''}`);
    console.log(`(${data.count} resources)`);
  } else if (sub === 'get') {
    const slug = args[2];
    if (!slug || slug.startsWith('-')) die('Usage: hub resource get <slug>');
    const data = runResourceGet({ slug });
    process.stdout.write(data.card.endsWith('\n') ? data.card : data.card + '\n');
    if (data.out.length) { console.log('→ out:'); for (const e of data.out) console.log(`   ${e.rel} → ${e.to}`); }
    if (data.in.length) { console.log('← in:'); for (const e of data.in) console.log(`   ${e.from} —${e.rel}→`); }
  } else {
    die('resource subcommands: set, list, get');
  }
  done(0);
});

command('secret', () => {
  const sub = args[1];
  const teamRoot = (() => { try { return resolveQueueRoot(); } catch { return null; } })();
  const name = args[2];
  try {
    if (sub === 'set') {
      if (!name) die('Usage: hub secret set <name>   (value is read from stdin)');
      // stdin only. A value in argv is visible in `ps` to every user on the box
      // and lands in the typist's shell history; there is no flag for it on
      // purpose.
      const value = fs.readFileSync(0);   // Buffer: a binary secret must survive
      if (!value.length) die('nothing on stdin — pipe the value in, e.g. `printf %s "$V" | hub secret set NAME`');
      const { file, bytes } = setSecret(name, value, { teamRoot });
      console.log(`stored ${name} (${bytes} bytes, 0600) at ${file}`);
      console.log('NOT encrypted at rest: this is a 0600 file outside the replicated hub, nothing more.');
      done(0);
    } else if (sub === 'get') {
      if (!name) die('Usage: hub secret get <name>');
      process.stdout.write(getSecret(name, { teamRoot }));   // Buffer, written raw
      done(0);
    } else if (sub === 'path') {
      if (!name) die('Usage: hub secret path <name>');
      console.log(secretPath(name, { teamRoot }));
      done(0);
    } else if (sub === 'list' || sub === undefined) {
      const rows = listSecrets({ teamRoot });
      console.log(`secrets in ${secretsRoot()} (outside the hub, never replicated):`);
      if (!rows.length) console.log('  (none)');
      for (const r of rows) console.log(`  ${r.name}  ${r.bytes} bytes  ${r.mode}  ${r.modified}`);
      const bad = auditModes({ teamRoot });
      for (const b of bad) console.log(`  ! ${b.path} is ${b.mode}, want ${b.want}`);
      done(bad.length ? 1 : 0);
    } else if (sub === 'backup') {
      const names = name ? [name] : listSecrets({ teamRoot }).map(r => r.name).filter(n => n !== 'backup-passphrase');
      if (!names.length) die('nothing to back up');
      for (const n of names) {
        const { file, bytes } = backupSecret(n, { teamRoot });
        console.log(`  ${n} -> ${file} (${bytes} bytes, AES-256)`);
      }
      console.log(`\nThese ride the hub's replication, so they survive losing this disk.`);
      console.log(`They do NOT survive losing this machine unless the passphrase is also`);
      console.log(`kept somewhere else — it lives only in ${secretsRoot()}, outside the hub`);
      console.log(`on purpose. A backup whose key exists in exactly one place is a backup`);
      console.log(`of nothing.`);
      done(0);
    } else if (sub === 'restore') {
      if (!name) die('Usage: hub secret restore <name>');
      const { file, bytes } = restoreSecret(name, { teamRoot });
      console.log(`restored ${name} (${bytes} bytes) to ${file}`);
      done(0);
    } else if (sub === 'verify') {
      const rows = verifyBackups({ teamRoot });
      console.log(`encrypted backups in ${backupDir(teamRoot)}:`);
      if (!rows.length) console.log('  (none)');
      let bad = 0;
      for (const r of rows) {
        console.log(`  ${r.name}: ${r.status}`);
        if (/FAIL|DIFFERS/.test(r.status)) bad++;
      }
      done(bad ? 1 : 0);
    } else if (sub === 'rm') {
      if (!name) die('Usage: hub secret rm <name>');
      console.log(removeSecret(name, { teamRoot }) ? `removed ${name}` : `no secret named ${name}`);
      done(0);
    } else {
      die('secret subcommands: set <name> (stdin), get <name>, path <name>, list, backup [name], restore <name>, verify, rm <name>');
    }
  } catch (e) { die(e.message); }
});

command('graph', () => {
  const pf = getFlag('-p') || getFlag('--project');
  const data = runGraph({
    project: (typeof pf === 'string') ? pf : undefined,
    type: (typeof getFlag('--type') === 'string') ? getFlag('--type') : undefined,
  });
  const label = (s) => {
    const n = data.nodes[s];
    if (!n) return s + ' ⚠missing';
    const meta = [n.type && n.type !== 'project' ? n.type : null, n.address].filter(Boolean).join('·');
    return s + (meta ? ` (${meta})` : '');
  };
  const byFrom = {};
  for (const e of data.edges) (byFrom[e.from] = byFrom[e.from] || []).push(e);
  const froms = Object.keys(byFrom).sort();
  if (!froms.length) console.log('(no relationships yet — add edges in card frontmatter, e.g. runs_on: [[vm1]], or: hub resource set vm1 --link runs_on:hubd)');
  for (const f of froms) {
    console.log(label(f));
    for (const e of byFrom[f]) console.log(`  └─ ${e.rel} → ${label(e.to)}`);
  }
  if (data.dangling.length) {
    console.log('\n⚠ dangling (target has no card — create it or it stays a note):');
    for (const d of data.dangling) console.log(`  ${d.from} —${d.rel}→ ${d.to}`);
  }
  done(0);
});

command('section', () => {
  // `hub section add <proj> <section> "<text>"` — one line into one section, everything else
  // in the card untouched. Sits next to `hub sections` (which lists the vocabulary).
  const SU = 'Usage: hub section add <project> <section> "<text>" --by <you> [--src <where it came from>] [--set]';
  if (args[1] !== 'add') die(SU);
  let pos; try { pos = positionals(2, { values: ['--by', '--src'], booleans: ['--set'] }); } catch (e) { die(e.message + '\n' + SU); }
  const [project, section, text] = pos;
  if (!project || !section || !text) die(SU);
  if (pos.length > 3) die(`unexpected extra argument ${JSON.stringify(pos[3].slice(0, 40))} — quote the text as one argument.\n${SU}`);
  const src = getFlag('--src');
  let r;
  try {
    r = runSectionAdd({ project, section, text, by: authorOrDie('--by'),
      provenance: typeof src === 'string' ? src : undefined, mode: args.includes('--set') ? 'set' : 'append' });
  } catch (e) { die(e.message); }
  console.log(`${r.project} → ## ${r.section}${r.created ? '  (section created — check the name if you expected it to exist)' : ''}`);
  done(0);
});

/* `hub goal <project> [<task-id> | --clear] --by <head>` — the one task the project works toward.
 * With no id it says what the goal is and which of its parts can start now (lib/core.mjs, runGoal). */
command('goal', () => {
  const usage = 'Usage: hub goal <project> [<task-id> | --clear] [--reason "<why>"] --by <head>   |   hub goal <project> [--json]';
  let pos; try { pos = positionals(1, { values: ['--by', '--reason', '-p', '--project'], booleans: ['--clear', '--json'] }); } catch (e) { die(e.message + '\n' + usage); }
  const project = pos[0] || getFlag('-p');
  if (!project || project === true) die(usage);
  const id = pos[1];
  let r;
  try {
    r = id == null && !args.includes('--clear') ? runGoal({ project })
      : runGoal({ project, task: id, clear: args.includes('--clear'), by: authorOrDie('--by'), reason: getFlag('--reason') || undefined });
  } catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  if (r.ok) { console.log(r.goal ? `goal of ${r.project}: #${r.goal} — hub now hands out its parts first` : `goal of ${r.project} cleared`); done(0); }
  if (!r.goal) { console.log(`${r.project} has no goal: hub goal ${r.project} <task-id> --by <head>`); done(0); }
  console.log(`goal of ${r.project}: #${r.goal}${r.status ? ' (' + r.status + ')' : ''} ${r.text ? String(r.text).slice(0, 100) : ''}`);
  console.log(`  ${r.open} open on the way; ready now: ${r.ready.length ? r.ready.map(x => '#' + x).join(' ') : 'none'}`);
  done(0);
});

/* `hub sweep [--force] [--dry] [--json]` — run the acceptance command of each open task that has one
 * and whose assignee works on this node; exit 0 closes the task (lib/sweep.mjs). At most once per
 * 10 minutes per node unless --force; the timer is cron or a reactions.json rule. */
command('sweep', () => {
  const usage = 'Usage: hub sweep [--force] [--dry] [--json]';
  try { positionals(0, { values: [], booleans: ['--force', '--dry', '--json'] }); } catch (e) { die(e.message + '\n' + usage); }
  const r = runSweep({ force: args.includes('--force'), dry: args.includes('--dry') });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  if (r.tooSoon) { console.log(`swept at ${r.last}; next not before ${r.next} (once per ${SWEEP_MIN_S / 60} min; --force to run now)`); done(0); }
  for (const x of r.closed) console.log(`closed #${x.id}: ${x.why}`);
  for (const x of r.failed) console.log(`open   #${x.id}: ${x.why}`);
  for (const x of r.skipped) console.log(`skip   #${x.id}: ${x.why}`);
  console.log(`sweep on ${r.node}: ${r.ran} ran, ${r.closed.length} closed, ${r.failed.length} still open, ${r.skipped.length} skipped`);
  done(0);
});

command(['now', 'whatnext'], () => {
  const NU = 'Usage: hub now [project] [--assignee <who>]   |   hub now [project] --for <role> [--only-tags a,b] [--skip-tags a,b] [--json]';
  const proj = args[1] && !args[1].startsWith('-') ? args[1] : (getFlag('-p') || null);
  const role = getFlag('--for'), assignee = getFlag('--assignee');
  const onlyTags = getFlags('--only-tags'), skipTags = getFlags('--skip-tags');
  if (role === true || assignee === true) die(NU);
  if (!role && (onlyTags.length || skipTags.length)) die('--only-tags and --skip-tags filter what a role is handed: pass --for <role>\n' + NU);
  if (role && assignee) die('--for <role> already takes the role\'s own tasks first; pass one of --for and --assignee\n' + NU);
  let r;
  try { r = runNext({ project: proj || undefined, assignee: assignee || undefined, ...(role ? { for: role, onlyTags, skipTags } : {}) }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 2)); done(0); }
  if (!r.task) { console.log('nothing to do: ' + r.why); done(0); }
  const t = r.task;
  console.log(`#${t.id} [${t.project}]${t.deadline ? ' \u23f0' + t.deadline : ''}${t.assignee ? ' @' + t.assignee : ''}`);
  console.log(t.text);
  if (t.prep) { console.log(''); for (const l of renderPrep(t.prep, r.prepared === false ? 'not fresh' : 'fresh')) console.log(l); }
  console.log(`\nwhy: ${r.why}`);
  if (role) {
    const k = r.skipped, passed = [[k.assigned, 'assigned to others'], [k.claimed, 'claimed by others'], [k.tags, 'off the tags'], [k.owner, "the owner's"], [k.stood, 'it reported blocked, no news since']]
      .filter(([n]) => n).map(([n, w]) => `${n} ${w}`);
    console.log(`(${r.eligible} of ${r.ready} ready for ${role}, ${r.blockedCount} blocked` + (passed.length ? `; passed over: ${passed.join(', ')}` : '') +
      (r.runnerUp ? `; next after it: #${r.runnerUp.id}` : '') + ')');
  } else console.log(`(${r.eligible} ready, ${r.blockedCount} blocked` + (r.runnerUp ? `; next after it: #${r.runnerUp.id}` : '') + ')');
  done(0);
});

/* hub holds <project> — what must be true for the project's goal, each line with the way it is
 * checked (lib/holds.mjs). add/set write one hold, drop takes one off the list, run runs the
 * machine checks whose folder is on this node. */
command('holds', () => {
  const HU = 'Usage: hub holds <project> [--json]\n' +
    '       hub holds add <project> --text "<what must be true>" [--said "<the words that decide it>"] (--check "<command>" --dir <abs path> | --human "<who looks, when>" | --unchecked "<why nobody does>") --by <head>\n' +
    '       hub holds set <project> <n> [--text …] [--said …] [--check … --dir … | --human … | --unchecked …] --by <head>\n' +
    '       hub holds drop <project> <n> --why "<reason>" --by <head>\n' +
    '       hub holds run <project> [<n>] | --all [--timeout <s>] [--dry] [--by <role>] [--json]';
  const verbs = ['add', 'set', 'drop', 'run'];
  const verb = verbs.includes(args[1]) ? args[1] : null;
  let pos; try { pos = positionals(verb ? 2 : 1, { values: ['--text', '--said', '--check', '--dir', '--human', '--unchecked', '--why', '--timeout', '--by', '-p', '--project'], booleans: ['--json', '--dry', '--all'] }); } catch (e) { die(e.message + '\n' + HU); }
  if (verb === 'run' && args.includes('--all')) {
    let all; try { all = runHoldsRunAll({ timeout: getFlag('--timeout'), dry: args.includes('--dry'), by: getFlag('--by') || process.env.HUBD_AGENT || null }); } catch (e) { die(e.message); }
    if (args.includes('--json')) console.log(JSON.stringify(all));
    else for (const r of all.projects) console.log(`${r.project}: ${r.results.length} check(s) run, ${r.results.filter(x => !x.ok).length} failed, ${r.flipped.length} changed, ${r.skipped.length} skipped (another node, or not measurable now)`);
    done(0);
  }
  const project = pos[0] || getFlag('-p');
  if (!project || project === true) die(HU);
  const str = (f) => { const v = getFlag(f); return typeof v === 'string' ? v : undefined; };
  const json = args.includes('--json');
  let r;
  try {
    if (!verb) {
      r = runHolds({ project });
      if (json) { console.log(JSON.stringify(r, null, 2)); done(0); }
      const c = r.counts;
      console.log(`goal of ${r.project}: #${r.goal} — ${r.total} hold(s): ${c.green} ok, ${c.red} red, ${c.unrun} not run, ${c.human} by a human, ${c.unchecked} unchecked, ${c.reading} reading(s)`);
      for (const l of renderHolds(r.rows)) console.log(l);
      if (!r.total) console.log('  nothing says what must be true for this goal yet: hub holds add ' + r.project + ' --text "…" …');
      else console.log(r.how);
      done(0);
    }
    if (verb === 'run') {
      r = runHoldsRun({ project, n: pos[1], timeout: str('--timeout'), dry: args.includes('--dry'), by: getFlag('--by') || process.env.HUBD_AGENT || null });
      if (json) { console.log(JSON.stringify(r)); done(r.results.some(x => !x.ok) ? 1 : 0); }
      for (const x of r.results) console.log(`  ${x.n}. ${x.ok ? 'ok' : x.timedOut ? 'FAILED (timed out)' : 'FAILED'}` + (r.flipped.some(f => f.n === x.n) ? '  (changed, written)' : ''));
      for (const x of r.skipped) console.log(`  ${x.n}. skipped: ${x.why}`);
      console.log(`${r.project}: ${r.results.length} check(s) run, ${r.results.filter(x => !x.ok).length} failed, ${r.skipped.length} skipped (another node, or not measurable now)`);
      done(r.results.some(x => !x.ok) ? 1 : 0);
    }
    const by = authorOrDie('--by');
    if (verb === 'drop') {
      if (pos[1] == null) die(HU);
      r = runHoldSet({ project, n: pos[1], drop: str('--why') || true, by });
    } else {
      if (verb === 'set' && pos[1] == null) die(HU);
      r = runHoldSet({ project, ...(verb === 'set' ? { n: pos[1] } : {}), text: str('--text'), said: str('--said'), check: str('--check'), dir: str('--dir'), human: str('--human'), unchecked: str('--unchecked'), by });
    }
  } catch (e) { die(e.message + (/required|Usage/.test(e.message) ? '\n' + HU : '')); }
  if (json) { console.log(JSON.stringify(r)); done(0); }
  if (r.dropped) console.log(`hold ${r.n} of the goal #${r.goal} dropped`);
  else { console.log(`hold ${r.hold.n} of the goal #${r.goal} ${r.added ? 'added' : 'changed'}`); for (const l of renderHolds([r.hold])) console.log(l); }
  done(0);
});

/* hub prep [project] — what a strong role should go over before workers take it (hub_prep). */
command('prep', () => {
  const PU = 'Usage: hub prep [project] [--stats] [--all] [--limit N] [--json]';
  declareFlags('--stats', '--limit');
  let pos; try { pos = positionals(1, { values: ['--limit', '-p', '--project'], booleans: ['--stats', '--all', '--json'] }); } catch (e) { die(e.message + '\n' + PU); }
  const lim = getFlag('--limit');
  let r;
  try { r = runPrep({ project: pos[0] || getFlag('-p') || undefined, stats: args.includes('--stats'), full: args.includes('--all'), ...(typeof lim === 'string' ? { limit: lim } : {}) }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 2)); done(0); }
  const c = r.counts;
  console.log(`${r.project || 'all projects'}: ${r.startable} task(s) a worker can start — ${c.fresh} prepared, ${c.returned} returned, ${c.big} outgrown, ${c.stale} stale, ${c.none} not prepared`);
  for (const x of r.rows) {
    console.log(`  #${x.id} ${x.state.toUpperCase()}${x.assignee ? ' @' + x.assignee : ''} · ${x.reason}`);
    console.log(`      ${x.text}`);
    for (const f of (x.facts || [])) console.log(`      ${f.ts} ${f.by} [${f.class}] ${f.learned}`);
  }
  if (r.total > r.rows.length) console.log(`  … ${r.total - r.rows.length} more (--all)`);
  if (r.effect) for (const [k, b] of Object.entries(r.effect))
    console.log(`${k}: ${b.turns} turn(s) on ${b.tasks} task(s) in ${r.windowDays} days` + (b.turns ? ` — done ${b.doneShare}%, ended on the dispatch ${b.returnShare}%` : ''));
  if (r.rows.length) console.log(r.how);
  done(0);
});

command('agenda', () => {
  const proj = args[1] && !args[1].startsWith('-') ? args[1] : (getFlag('-p') || null);
  const r = runAgenda({ project: proj || undefined });
  const P = (title, rows, fmt) => { if (rows.length) { console.log(`\n${title} (${rows.length}):`); for (const x of rows) console.log('  ' + fmt(x)); } };
  console.log(`\u2500\u2500 AGENDA${proj ? ' \u00b7 ' + proj : ''} \u00b7 ${r.generated} \u2500\u2500  ready ${r.counts.eligible} \u00b7 held ${r.counts.held} \u00b7 blocked ${r.counts.blocked}`);
  const line = (x) => `#${x.id} [${x.project}]${x.deadline ? ' \u23f0' + x.deadline : ''}${x.assignee ? ' @' + x.assignee : ''} ${x.text}`;
  P('NOBODY HOLDS (high, no assignee for over an hour)', r.unowned, x => `#${x.id} [${x.project}] ${x.ageHours}h ${x.text}`);
  P('DEADLOCKED (waits on nobody, or in a loop)', r.deadlocks, x => `#${x.id} [${x.project}]${x.assignee ? ' @' + x.assignee : ''} ${x.why}`);
  P('OVERDUE', r.overdue, line);
  P('DUE SOON', r.dueSoon, line);
  P('OWNER BUTTONS (only a human can press)', r.ownerButtons, line);
  P('AGENT WORK, READY NOW', r.agentReady, line);
  P('HELD BY THE OWNER (not ready)', r.held, line);
  P('BLOCKED', r.blocked, x => line(x) + '  \u2190 waits on #' + x.waitingOn.join(' #'));
  if (!r.counts.eligible && !r.counts.held && !r.counts.blocked) console.log('\nnothing open');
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

command('usage', () => {
  if (args[1] === 'add') {
    let r;
    try {
      r = runUsageAdd({
        agent: authorOrDie('--agent'), project: getFlag('-p') || undefined, task: getFlag('--task') || undefined,
        seconds: getFlag('--seconds'), tokensIn: getFlag('--tokens-in'), tokensOut: getFlag('--tokens-out'),
        costUsd: getFlag('--cost'), model: getFlag('--model') || undefined,
      });
    } catch (e) { die(e.message); }
    const x = r.recorded;
    console.log(`recorded for ${x.agent}${x.project ? ' [' + x.project + ']' : ''}${x.task ? ' #' + x.task : ''}: ` +
      [x.seconds !== null ? x.seconds + 's' : null, (x.tokensIn || x.tokensOut) ? ((x.tokensIn || 0) + (x.tokensOut || 0)) + ' tokens' : null,
       x.costUsd !== null ? '$' + x.costUsd : null].filter(Boolean).join(', '));
    done(0);
  }
  const days = parseInt(String(getFlag('--days') || '7'), 10);
  const r = runUsage({ days, project: getFlag('-p') || undefined });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  console.log(`\u2500\u2500 USAGE \u00b7 ${days}d${r.project ? ' \u00b7 ' + r.project : ''} \u2500\u2500`);
  console.log(`SUPPLIED by callers (${r.supplied.calls} report(s)): ${Math.round(r.supplied.seconds / 60)} min \u00b7 ` +
    `${r.supplied.tokensIn + r.supplied.tokensOut} tokens \u00b7 $${r.supplied.costUsd}`);
  for (const [p, v] of Object.entries(r.supplied.byProject).sort((x, y) => y[1].costUsd - x[1].costUsd).slice(0, 10)) {
    console.log(`  ${p}: ${Math.round(v.seconds / 60)} min \u00b7 ${v.tokens} tokens \u00b7 $${Math.round(v.costUsd * 100) / 100}`);
  }
  console.log(`MEASURED by the hub: ${r.measured.tasksClosed} task(s) closed` +
    (r.measured.medianDaysToClose !== null ? `, median ${r.measured.medianDaysToClose}d open-to-close` : ''));
  console.log('note: ' + r.note);
  done(0);
});

/* ── sessions, prices, stats ── */
const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));
const fmtUsd = (x) => (x === null || x === undefined ? 'unpriced' : '$' + (x >= 100 ? Math.round(x) : x >= 1 ? x.toFixed(2) : x >= 0.01 ? x.toFixed(4) : x ? +x.toPrecision(2) : 0));
function costLine(x) {
  return `${fmtTok(x.tokens)} tok · ${x.steps} steps · notional ${fmtUsd(x.notional)}${x.approx ? ' (approx)' : ''}` +
    (x.notional !== null && x.unpricedTokens ? ` + ${fmtTok(x.unpricedTokens)} unpriced` : '') +
    (x.paid ? ` · paid $${x.paid}` : '') + (x.attempts !== undefined ? ` · ${x.attempts} attempt(s)` : '');
}

command('sessions', () => args[1] === 'ingest', () => {
  const v = {};
  for (const k of ['opencode', 'rows', 'omp', 'claude', 'commandcode', 'node', 'db', 'role']) {
    const x = getFlag('--' + k);
    if (x === true) die(`--${k} needs a value`);
    v[k] = x || undefined;
  }
  runSessionsIngest({ ...v, dry: args.includes('--dry') })
    .then(r => {
      if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
      console.log(`${r.sessions} session(s) read as ${r.node}/${r.db}: ${r.added} new, ${r.updated} changed, ${r.unchanged} unchanged` +
        (r.probes ? `, ${r.probes} probe(s)` : '') + (r.dry ? ' — dry, nothing written' : r.written ? ` → ${r.file}` : ''));
      done(0);
    }).catch(e => die(e.message));
});

command('price', () => {
  const sub = args[1];
  if (sub === 'pull') {
    const from = getFlag('--from');
    if (from === true) die('--from needs a file');
    runPricePull({ from: from || undefined, dry: args.includes('--dry') }).then(r => {
      if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
      console.log(`${r.listings} listing(s) on ${r.date}: ${r.changed} new or changed rate(s)` + (r.dry ? ' — dry, nothing written' : r.file ? ` → ${r.file}` : ''));
      done(0);
    }).catch(e => die(e.message));
    return;
  }
  if (sub === 'map') {
    let pos; try { pos = positionals(2, { values: ['--by'] }); } catch (e) { die(e.message); }
    const r = runPriceMap({ ours: pos[0], to: pos[1], by: authorOrDie('--by') });
    console.log(r.to ? `${r.map} is priced as ${r.to}` : `${r.map} is not priced`);
    done(0);
  }
  if (sub === 'list') {
    const r = runPriceList();
    if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
    console.log(`${r.listings} listing(s) in the snapshots, ${r.maps} mapped model(s)`);
    for (const m of r.models) {
      const rate = m.rate ? `in $${+(m.rate.in * 1e6).toFixed(4)}/M out $${+(m.rate.out * 1e6).toFixed(4)}/M (${m.rate.date})` : 'no rate';
      console.log(`  ${m.model}: ${fmtTok(m.tokens)} tok, ${m.steps} steps → ${m.listing || '—'} [${m.via}${m.candidates ? ': ' + m.candidates.join(', ') : ''}] ${rate}`);
    }
    if (r.unpriced.length) console.log(`unpriced: ${r.unpriced.join(', ')} — hub price map <model> <OpenRouter id | -> --by <you>`);
    done(0);
  }
  die('price subcommands: pull [--from <file>] [--dry], map <our model> <OpenRouter id | -> --by <you>, list');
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

command('stats', () => {
  const val = (k) => { const v = getFlag(k); if (v === true) die(`${k} needs a value`); return v || undefined; };
  const r = runStats({ group: val('--group'), since: val('--since'), project: val('-p'), role: val('--role'), task: val('--task'), check: args.includes('--check') });
  if (args.includes('--json')) { console.log(JSON.stringify(r)); done(0); }
  if (r.group === 'attempt') die('--group attempt is for --json: one row per attempt');
  if (r.empty) { console.log(r.note); done(0); }
  const n = parseInt(String(getFlag('-n') || '20'), 10);
  const S = r.summary;
  console.log(`\u2500\u2500 STATS \u00b7 rule ${r.rule} \u00b7 as of ${r.asOf}${r.since ? ' \u00b7 since ' + r.since : ''}${r.project ? ' \u00b7 ' + r.project : ''} \u2500\u2500`);
  console.log(`READ      ${S.sessions.work} session(s) + ${S.sessions.probe} probe(s)`);
  console.log(`  bound     ${costLine(S.bound)}`);
  console.log(`  unbound   ${costLine(S.unbound)}`);
  console.log(`  probes    ${costLine(S.probes)}`);
  const A = S.attempts;
  const V = S.verdicts, F = A.outcomeFrom || {};
  console.log(`MEASURED  ${A.total} attempt(s): ${A.accepted} accepted, ${A.rejected} rejected · not judged: ${A.done} closed by their role, ${A.dropped} dropped for other work, ${A.abandoned} abandoned · ${A.open} open` +
    (A.unknown ? ` · ${A.unknown} outcome unknown` : ''));
  console.log(`  judged by: ${F.verdict || 0} VERDICT, ${F.decision || 0} decision naming the task, ${(F.branch || 0) + (F.commit || 0)} decision naming its branch or commit, ${F.close || 0} close by another` +
    ` \u00b7 ${V.unreadable} decision(s) naming no work, ${V.byWorkLost} naming work no attempt touched, ${V.noAttempt} without an attempt`);
  if (S.waste.attempts) console.log(`  rejected work: ${costLine(S.waste)}`);
  const E = S.empty;
  if (E.repeats || E.invalid || E.errors) console.log(`  ${E.repeats} repeated call(s), ${E.invalid} invalid call(s), ${E.errors} errored message(s)`);
  if (S.unresolvedRefs.count) console.log(`  ${S.unresolvedRefs.count} order(s) name a task the hub does not hold: ` + S.unresolvedRefs.examples.map(x => `#${x.ref}×${x.n}`).join(' '));
  if (r.task) {
    const t = r.task;
    console.log(`\n#${t.task} [${t.project}] ${t.title}`);
    console.log(`  ${costLine(t)} · order ${fmtTok(t.order)} / carried ${fmtTok(t.carried)}` + (t.outcome ? ` · ${t.outcome}ed` : '') + (t.hours !== null ? ` · ${t.hours}h order to verdict` : ''));
    for (const x of t.attemptList) {
      console.log(`  ${x.start} ${x.role}${x.from ? ' (from ' + x.from + ')' : ''}: ${fmtTok(x.tokens)} tok, ${x.steps} steps, ${x.models.join(', ') || 'no model'}` +
        ` \u2192 ${x.outcome || (x.end ? 'closed, no verdict' : 'open')}`);
    }
  } else {
    const key = r.group;
    console.log(`\nby ${key}`);
    for (const x of r.rows.slice(0, n)) {
      const head = key === 'task' ? `#${x.task} [${x.project}] ${x.title}` : x[key];
      console.log(`  ${head}`);
      console.log(`    ${costLine(x)}` + (key === 'task'
        ? (x.outcome ? ` · ${x.outcome}ed` : '') + (x.hours !== null ? ` · ${x.hours}h` : '')
        : ` · ${x.accepted} accepted, ${x.rejected} rejected` + (x.notionalPerAccepted ? ` · ${fmtUsd(x.notionalPerAccepted)} per accepted` : '')));
      if (x.perAcceptedTask) {
        const P = x.perAcceptedTask;
        console.log(`    per accepted task (${P.tasks}): ${fmtTok(P.tokens)} tok \u00b7 ${P.hours}h \u00b7 ${P.attempts} attempt(s) \u00b7 notional ${fmtUsd(P.notional)}` + (P.paid ? ` \u00b7 paid $${P.paid}` : ''));
      }
      if (x.notJudged && x.notJudged.attempts) console.log(`    not judged: ${x.notJudged.attempts} attempt(s), ${fmtTok(x.notJudged.tokens)} tok (${x.notJudged.done} closed by their role, ${x.notJudged.dropped} dropped, ${x.notJudged.abandoned} abandoned)`);
    }
    if (r.rows.length > n) console.log(`  … ${r.rows.length - n} more (-n ${r.rows.length})`);
  }
  if (r.check) {
    const c = r.check;
    console.log(`\ncheck: ${c.ok ? 'ok' : 'FAILED'} \u2014 sessions ${c.sessions.join('/')} = bound ${c.bound.join('/')} + unbound ${c.unbound.join('/')} + probes ${c.probes.join('/')}` +
      (c.sessionTotalsDiffer ? ` · ${c.sessionTotalsDiffer} session(s) whose own totals differ from their steps` : ''));
    done(c.ok ? 0 : 1);
  }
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

command('sections', () => {
  console.log('section key      heading   (single source for card scaffold + report routing)');
  for (const s of sectionsConfig()) console.log('  ' + pad(s.key, 16) + s.heading + (s.scaffold === false ? '   (not in new cards; written when needed)' : ''));
  console.log('\nlocalise in ONE file → HUB/sections.json  (merged by key onto the defaults)');
  console.log('  e.g. { "decisions": "<your heading>", "next": {"heading":"...","hint":"..."} }');
  done(0);
});

command('harvest', () => {
  const p = harvestPrompt();
  if (!p) die('HARVEST.md not found in this hubd package');
  console.log(p);   // paste-able Harvest Protocol prompt — ships with the code, not the repo
  done(0);
});

/* A role's rules from prompts/meta (lib/prompts.mjs). Exit 1 means only "--check found the file
 * different from the render", so a loop can tell stale rules from a broken template or a missing
 * variable, which exit 2 and write nothing. */
command('prompts', () => {
  const fail = (m) => { console.error('Error: ' + m); process.exit(2); };
  const usage = 'hub prompts render <template> [--vars <json|file>] [--out <file> | --check <file>]';
  if (args[1] !== 'render') fail(`${usage}\n  templates: ${templateNames().join(', ')}`);
  let pos;
  try { pos = positionals(2, { values: ['--vars', '--out', '--check'] }); } catch (e) { fail(e.message); }
  if (pos.length !== 1) fail(`${usage}\n  templates: ${templateNames().join(', ')}`);
  const flag = (n) => { const v = getFlag(n); if (v === true) fail(`${n} needs a value`); return v; };
  const varsArg = flag('--vars'), out = flag('--out'), check = flag('--check');
  if (out && check) fail('--out and --check are two different runs: pick one');
  let vars = {};
  if (varsArg) {
    const inline = varsArg.trimStart().startsWith('{');
    let src = varsArg;
    if (!inline) { try { src = fs.readFileSync(varsArg, 'utf8'); } catch (e) { fail(`--vars ${varsArg}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); } }
    try { vars = JSON.parse(src); } catch (e) { fail(`--vars${inline ? '' : ' ' + varsArg}: not JSON (${e.message})`); }
  }
  let text;
  try { text = renderPrompt(pos[0], vars); } catch (e) { fail(e.message); }
  if (check) {
    let have = null;
    try { have = fs.readFileSync(check, 'utf8'); } catch {}
    if (have === text) { console.log(`${check}: matches the render of ${pos[0]}`); done(0); }
    if (have === null) { console.error(`${check}: missing — the render of ${pos[0]} has ${text.split('\n').length} lines`); process.exit(1); }
    console.error(`${check} differs from the render of ${pos[0]} (- only in the file, + only in the render):`);
    console.error(lineDiff(have, text).join('\n'));
    process.exit(1);
  }
  if (out) {
    const tmp = `${out}.tmp.${process.pid}`;
    try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, out); } catch (e) { try { fs.unlinkSync(tmp); } catch {} fail(`--out ${out}: ${e.message}`); }
    done(0);
  }
  writeAllSync(1, text);
  done(0);
});

// Who is running this command. Was `--agent || $USER || 'cli'`, which recorded 41
// 'cli' and 19 'root' entries — the shell user, not the function doing the work, and
// agents shell out to this CLI too, so "it came from a terminal" never meant "a human
// did it". Now the caller says so explicitly, or HUBD_AGENT does it for them.
function authorOrDie(flag) {
  const v = (getFlag(flag) || process.env.HUBD_AGENT || '').trim();
  if (!v) die(`${flag} required (or set HUBD_AGENT): the function doing this, e.g. "dev-hubd"`);
  return v;
}

command('gc', () => {
  /* The classes that are judged by name (lib/gc.mjs): listed first, moved only with --apply --by.
   * Nothing is ever unlinked from the mesh — a queue goes to queues/archive/ with its bytes intact,
   * which is the one deletion mesh-sync accepts. */
  const daysF = getFlag('--days');
  let g;
  try { g = runHubGc({ days: typeof daysF === 'string' ? parseInt(daysF, 10) : 14, apply: args.includes('--apply'), by: args.includes('--apply') ? authorOrDie('--by') : undefined }); }
  catch (e) { die(e.message); }
  if (args.includes('--json')) { console.log(JSON.stringify(g)); done(0); }
  for (const n of g.notes) console.log('  note: ' + n);
  const show = (title, rows, fmt) => { if (!rows.length) return; console.log(`\n${title} (${rows.length}):`); for (const x of rows) console.log('  ' + fmt(x)); };
  const L = g.local;
  show('this node\'s own litter (never synced)', [
    ...L.locks.map(f => 'stale lock ' + f), ...L.backups.map(f => 'task cache backup ' + f), ...L.tmp.map(f => 'stale tmp ' + f),
    ...L.readers.map(n => 'idle reader ' + n + ' → .qstate/_archive/'), ...(L.sessions ? [L.sessions + ' session record(s) older than 7d'] : []),
  ], x => x);
  show(`queues of no live role, untouched ${g.days}d+, that this node may archive`, g.queues, q => `${pad(q.file, 44)} ${pad(q.reason, 20)} ${pad(q.idleDays + 'd', 5)} ${pad(q.bytes + 'B', 8)} ${q.whose}`);
  show('left where they are', g.skipped, q => `${pad(q.file, 44)} ${q.why}`);
  show('dead waiter markers', g.waiters, w => `${w.file}  (pid ${w.pid ?? '?'})`);
  show(`presence of names that are not roles, ${g.days}d+ old`, g.presence, p => `${pad(p.agent, 30)} last ${p.lastSeen}`);
  show('environment notices whose cause is gone', g.env, e => `${e.kind}: ${e.value}`);
  show('open tasks on names that are not live roles — decide per project, gc never touches them', g.tasks,
    t => `${pad(t.assignee, 24)} ${pad(t.reason, 20)} ${t.count} task(s) in ${t.projects.join(', ')}`);
  const litter = L.locks.length + L.backups.length + L.tmp.length + L.readers.length + L.sessions;
  if (!g.apply) {
    if (g.queues.length || g.waiters.length || g.presence.length || g.env.length || litter) console.log(`\ndry run, nothing touched — apply with: hub gc --apply --by <you>${g.days !== 14 ? ' --days ' + g.days : ''}`);
    else console.log('\nnothing to clean');
  } else {
    console.log(`\narchived ${g.moved.length} queue file(s) to queues/archive/, removed ${g.waitersRemoved} waiter marker(s), archived ${g.presenceMoved} presence record(s), cleared ${g.envCleared} notice(s)`);
    console.log(`  local: removed ${g.localRemoved.removed} file(s), archived ${g.localRemoved.readers} idle reader(s), dropped ${g.localRemoved.sessions} session record(s)`);
    if (g.commit) console.log(`  one commit: ${g.commit} — mesh-sync carries it to every peer`);
    else if (g.moved.length) console.log(`  not committed${g.commitError ? ' (' + g.commitError + ')' : ''} — mesh-sync accepts the move on its next run, the bytes are in the archive`);
    for (const f of g.failed) console.log(`  FAILED ${f.file}: ${f.error}`);
  }
  done(0);
});

command('sync', () => {
  const pathArg = args[1] && !args[1].startsWith('-') ? args[1] : '.';
  const dir = path.resolve(pathArg);
  if (!fs.existsSync(dir)) die('Folder not found: ' + dir);
  const slug = slugify(path.basename(dir));
  const cardFile = path.join(PROJ, slug + '.md');
  let oldDigest = '';
  if (fs.existsSync(cardFile)) {
    oldDigest = digestOf(fs.readFileSync(cardFile, 'utf8')) || '';
  }
  const flagDigest = getFlag('-m') || getFlag('--digest');
  if (flagDigest && typeof flagDigest === 'string') {   // non-interactive (scriptable) sync
    const res = runSync({ path: dir, digest: flagDigest, agent: authorOrDie('--agent') });
    console.log(`Synced: ${res.project} → ${res.card}`);
    done(0);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const hint = oldDigest ? `[Enter = keep: "${oldDigest.slice(0, 60)}…"]` : '[new digest]';
  rl.question(`Digest ${hint}: `, (answer) => {
    rl.close();
    const digest = answer.trim() || oldDigest || undefined;
    const res = runSync({ path: dir, digest, agent: authorOrDie('--agent') });
    console.log(`Synced: ${res.project} → ${res.card}`);
    done(0);
  });
  // async readline keeps process alive until callback
});

command('install-hook', () => {
  const dir = path.resolve(args[1] || '.');
  const hooksDir = path.join(dir, '.git', 'hooks');
  if (!fs.existsSync(hooksDir)) die('Not a git repo: no .git/hooks in ' + dir);
  const hookFile = path.join(hooksDir, 'post-commit');
  const block = `# hubd >>>\nnode "${__filename}" _commit-hook "$(git rev-parse --show-toplevel)" &\n# <<< hubd\n`;
  if (fs.existsSync(hookFile)) {
    const existing = fs.readFileSync(hookFile, 'utf8');
    if (existing.includes('# hubd >>>')) {
      console.log('Hook already installed (idempotent)');
    } else {
      appendWhole(hookFile, '\n' + block);
      console.log('Block appended to existing hook');
    }
  } else {
    replaceFile(hookFile, '#!/bin/sh\n' + block);
  }
  fs.chmodSync(hookFile, 0o755);
  console.log('Hook: ' + hookFile);
  done(0);
});

command('_commit-hook', () => {
  // Hidden command: invoked from the post-commit hook. Must never break a commit.
  try {
    const repoPath = args[1];
    if (!repoPath) done(0);
    const info = sh('git log -1 --format=%H%n%an%n%s', repoPath);
    const parts = info.split('\n');
    const sha = parts[0], author = parts[1], subject = parts.slice(2).join(' ').trim();
    if (!sha) done(0);
    journalAppend({ ts: now(), project: slugify(path.basename(repoPath)), agent: 'git:' + author, kind: 'done', text: sha.slice(0, 7) + ' ' + subject });
  } catch {}
  done(0);
});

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
    const USAGE = 'Usage: hub queue send <role> "<text>" --from <who> [--task <id>] [--replaces <id>[,<id>...]] [--not-before <time>] [--class <owner class>] [--new-reader] [--json]\n' +
      '       hub queue send <role> --text "<text>" --from <who>     (text may start with "-")\n' +
      '       hub queue send <role> - --from <who> < file             (text from stdin)';
    let pos;
    try { pos = positionals(2, { values: ['--from', '--agent', '--task', '--text', '--replaces', '--not-before', '--class'], booleans: ['--new-reader', '--json'] }); } catch (e) { die(e.message + '\n' + USAGE); }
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
    try { sent = queueSendChecked(role, text, { from: authorOrDie(fromFlag), task: typeof taskRef === 'string' ? taskRef : undefined, newReader: args.includes('--new-reader'), replaces: replaces.length ? replaces : undefined, notBefore: args.includes('--not-before') ? getFlag('--not-before') : undefined, ownerClass: getFlag('--class') }); }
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
      queueWait(role, { timeout, subscriber, fromNow, work: args.includes('--tasks'), holder }).then(result => {
        if (json) { console.log(JSON.stringify(result)); done(result.changed ? 0 : 2); }
        if (result.changed) {
          if (result.text) console.log(result.text);
          if (result.tasks) console.log(`\n# about task(s): ${result.tasks.map(t => '#' + t).join(' ')} — report against them (DONE:/NOTE:) so the task carries the outcome`);
          if (result.work) printWork(role, result);
          done(0);
        } else {
          console.log('NO_CHANGES');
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
        : `${r.delivered} delivered, ${r.pending} pending`));
      // read is handled (task 387): what waits is `pending`; acks, where a runner sends them, are counted apart
      if (!r.fanout && r.delivered) console.log(`  read: ${r.delivered} (a block read counts as handled; one whose reader's session ended mid-turn goes to the next reader)${r.acked ? `; acked: ${r.acked}` : ''}`);
      // Read positions are mesh-wide: this node's cursor or any node's read mark, whichever is further.
      const readAt = (f) => f.readTo === null ? '   nobody has read this file — no cursor here, no read mark from any node'
        : `   read to ${f.readTo}/${f.bytes}B ` + (f.readBy ? `on ${f.readBy}${f.readAt ? ' at ' + f.readAt : ''}` : 'here') +
          (f.readBy && f.cursor !== null && f.cursor < f.readTo ? ` (this node's cursor: ${f.cursor}B)` : '');
      for (const f of r.files) {
        console.log(`    ${f.node || '(legacy, no node)'}: ${f.total} total` +
          (r.fanout ? '' : `, ${f.delivered} delivered, ${f.pending} pending` + readAt(f)));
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
      const state = b.supersededBy ? `replaced by ${b.supersededBy}` : b.closed ? 'task closed' : b.pending === true ? 'pending' : b.pending === false ? 'read' : 'per reader';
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
      : (() => { try { return fs.readdirSync(qdir).filter(f => f.endsWith('.queue.md')).map(f => path.join(qdir, f)); } catch { return []; } })());
    let touched = 0, left = 0;
    for (const f of files) {
      let text; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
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
    const rest = positionals(2, {});
    if (rest.length < 2) {
      let open = []; try { open = rest.length ? openBlocksOf(rest[0]) : []; } catch {}
      die('Usage: hub queue ack <role> <block-id> [<block-id>...]' + (open.length ? `\nopen blocks of ${rest[0]}: ${open.join(' ')}` : ''));
    }
    let failed = 0;
    for (const id of rest.slice(1)) {
      try {
        const r = queueAck(rest[0], id, { root: resolveQueueRoot() });
        if (r && r.ok === false) failed++;
        console.log(r && r.ok === false ? `  ack ${id}: ${r.reason || 'not acked'}` : `  ack ${id}: acked`);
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

/* A hub to look at before any agent has written to one (demo.mjs). It writes only into the folder
 * it is given, never into this hub: a newcomer's first command must not leave a week of invented
 * work in their own journal. So it is on the read-only list of the dispatch, and the folder it
 * prints goes to every command after it through HUBD_DIR and HUBD_TEAM_DIR. */
command('demo', () => {
  const dir = path.resolve(positionals(1)[0] || path.join(os.tmpdir(), 'hubd-demo'));
  // a folder not there yet is placed by the nearest one that is (/tmp is /private/tmp on a Mac)
  const real = (p) => { const rest = []; for (;;) { try { return path.join(fs.realpathSync(p), ...rest); } catch {}
    const up = path.dirname(p); if (up === p) return path.join(p, ...rest); rest.unshift(path.basename(p)); p = up; } };
  // inside a hub or a team folder, the invented week would be synced to every node as real work
  for (const [what, root] of [['this hub', HUB], ['the team folder', process.env.HUBD_TEAM_DIR || process.env.HUBD_QUEUE_DIR]]) {
    if (!root) continue;
    const rel = path.relative(real(root), real(dir));
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) die(`${dir} is ${rel ? 'inside ' : ''}${what}; hub demo writes into a folder of its own`);
  }
  if (demoTarget(dir) === 'other') die(`${dir} is not empty and holds no earlier demo; give hub demo a new or empty folder`);
  const r = writeDemo(dir, { version: VERSION });
  // both: with HUBD_TEAM_DIR set, or a hub found above the cwd, the queues would be read from there
  const q = /[^\w@%+=:,./-]/.test(dir) ? `'${dir.replace(/'/g, "'\\''")}'` : dir;
  const env = `HUBD_DIR=${q} HUBD_TEAM_DIR=${q}`;
  console.log(`a demo hub in ${dir}: an invented team with ${r.tracks.length} tracks, ${r.roles} roles and ${r.nodes.length} machines, and a week of its work`);
  console.log('');
  console.log('Look at it (each command reads that folder only):');
  for (const [c, what] of [
    ['hub serve -p 7790', 'the board on http://localhost:7790, a port beside your own board: Summary, Tracks, Live, History'],
    ['hub board', 'every track in the terminal'],
    ['hub agenda', 'the day, split by who can act; one button waits for the owner'],
    ['hub reflect --promote --project relay', 'a rule the team keeps proposing, a candidate law'],
    ['hub recall "key server"', 'what the hub knows about it, dated'],
  ]) console.log(`  ${env} ${c}
      ${what}`);
  console.log('');
  console.log('Nothing in your own hub was read or written. Run hub demo again for a fresh week, or delete the folder.');
  done(0);
});

command('serve', () => {
  const port = parseInt((args.includes('-p') ? getFlag('-p') : null) || getFlag('--port') || '7777');   // -p is the port here, never --project
  startServer(port);
});

/* ── help, and the one dispatch ──
 * One line per command: its usage, then what it is for. `hub <cmd> --help` prints the lines of
 * that command. */
const HELP = [
  ['init [path] [--here]', 'scaffold a team folder (AGENTS.md, INBOX.md, queues/) in the folder you name, in this one with --here, else in your hub base'],
  ['setup --harness claude|gemini|opencode|omp|dsh --agent <name> [--scope user|project] [--hub <dir>] [--print | --prompt | --verify | --check | --uninstall]',
    'put hubd into a harness\'s MCP config, after trying the server; --check reads the config back and tries what it holds'],
  ['version | --version | -v', 'installed hubd version, and which copy is answering'],
  ['doctor', 'check hub base, team root, locks, queues and writer versions'],
  ['upgrade', 'refresh HUBD.md (the agent protocol) to the installed version'],
  ['self-update [<version>|latest] [--prefix <dir>]... [--dry]', 'install a release from its GitHub release, sha256-checked'],
  ['self-update --trunk [<branch>|<commit>] [--prefix <dir>]...', 'install a commit of the main line, its version marked with the commit'],
  ['status', 'project table'],
  ['brief [-h <hours>]', 'morning brief; work nobody holds: high tasks with no assignee, waits that end on nobody'],
  ['inbox [--hours <N>]', 'what needs a decision now (blocked/overdue/unassigned/stale locks)'],
  ['now [project] [--assignee <who>]', 'the one next thing to do'],
  ['now [project] --for <role> [--only-tags a,b] [--skip-tags a,b] [--json]', 'the first ready task this role may take: its own, else an unassigned one no one has started'],
  ['agenda [project]', 'the day, split by who can act, and the work nobody holds'],
  ['plan [project]', 'dependency-graph trajectory: ready now · critical path · unlock order · cycles'],
  ['whereami [cwd] [--json]', 'where am I: project, digest age, tasks, claims, who is here, journal tail, git inventory — first command after a compaction'],
  ['log [project|-p <project>] [-n 20] [--since 3h|<time>] [--agent <name>] [--to <role>] [--kind <k>] [--verdict accept|reject] [--ref <sha>] [--json]',
    'journal tail; --since: all of the window; --kind/--verdict/--ref: entries with that field (a commit by prefix); --json: every field, to included'],
  ['watch --as <name> [-p <proj>] [--since 1h] [--follow [--interval 5]] [--private] [--json | --exec <cmd>]', 'new journal entries, each shown once to the cursor <name>',
    'one pass and exit, or --follow; a new cursor starts now unless --since; --json: one entry per line; --exec: each entry to <cmd> on stdin, marked when it exits 0'],
  ['reactions [run] [--json]', 'the declared event -> action rules of <hub>/reactions.json: refused or valid, who holds each, how each last went',
    'run: one pass now, as the MCP server does every 30 s'],
  ['recall "<what do we know about X>" [--project <slug>] [--limit 20] [--stale-days N] [--json]', 'ranked, dated hits across cards, tasks, the journal and the project memory notes (memory/<project>/*.md; a note has no date)'],
  ['report [-p <proj>] --agent <you> [-k done|broken|blocked|note] [--to <role>] [--reflect <json|file>] [--json]', 'structured report → card sections (no input prints the template)',
    'DECIDE:/FACT:/HYPO:/COMM:/NEXT:/DONE:/TASK:/NOTE:/HANDOFF:/VERDICT: lines, via stdin (heredoc) or -m; --reflect: the turn\'s reflection as checked fields'],
  ['reflect --project <proj> [--since 7d] [--level turn|head|fleet] [--json]', 'the reflection digest: results and obstacles per role, the latest facts, repeated rules'],
  ['reflect --promote --project <proj> [--since 7d]', "candidates for the project's laws: a rule said by 2 roles"],
  ['reflect --retire <id|text> --reason "<why>" --project <proj> --by <head>', "take a law out of the card, into the project's history"],
  ['reflect --accept|--reject <id> --project <proj> --by <head>', "the head's verdict on a candidate; an accepted one is a law, in hub_context"],
  ['reflect --law "<the rule>" --project <proj> --by <head>', "the head dictates a law: no reflection has to have grown it first"],
  ['reflect --laws --project <proj>', "the project's laws, one per line"],
  ['decide "<what>" --why "<why>" -p <proj>', 'append a decision to ## Decisions'],
  ['next "<the one next action>" -p <proj>', 'set ## Next step'],
  ['task add "<text>" -p <proj> [-i high|med] [-d YYYY-MM-DD|+Nd] [--cat <cat>] [--tag <t>] [--assignee <who>] [--needs 1,2] [--resource <slug>] [--accept "<cmd>"] --by <you>', 'a new task; --accept: the check that closes it (hub sweep)'],
  ['task update <id> [--assignee <role>] [-p <project>] [-i <imp>] [-d <date>] [--text <t> [--replace]] [--resource <slug[,slug]>] [--needs <ids>] [--accept "<cmd>"] --by <you>', 'change one task (reassign it)',
    'new text or --resource (the whole set) is read again for cross-project review: the rulings on the old text stop counting'],
  ['task review <id> agree|object "<what the analysis showed>" [--worker <role>] [--project <slug>] --by <head>', 'a head rules for its project on a task that touches it',
    'a task the hub reads as touching another project (a resource part_of it, or a depends_on tie and its name in the text) is held: not startable, not closable, until the head of every project involved has ruled agree, each on the analysis of a worker of that project (--worker; a project with no live worker: the head alone); object keeps it held; hub sense <head> events says who is waited for'],
  ['sweep [--force] [--dry] [--json]', "run the open tasks' accept commands here; exit 0 closes the task"],
  ['task done <id> --why "<ground>" [--force] --by <you>', 'close a task on a ground: what was checked, what it showed'],
  ['task list [-p proj] [--status open|done|all] [--json]', 'tasks'],
  ['task prep <id> --step "<action>" [--step …] --check "<command>" [--file <path>]… [--trap "<text>"]… --by <head>', 'make a task ready for a plain executor: the steps in order, the files, the one check, the traps; the head\'s or a fleet role\'s to write'],
  ['holds <project> | holds add|set|drop|run <project> …', 'what must be true for the goal, each line with how it is checked: a command, a human, or nobody (said so); run runs the commands here'],
  ['prep [project] [--stats] [--all] [--limit N] [--json]', 'what a strong role should go over before workers take it: a prep a turn sent back, a task that outgrew its prep, a stale prep, then the unprepared; --stats: what the preps bought'],
  ['task get <id> [--json]', 'one task, where else its id appears, what holds it (who has each task it waits on), its cross-project review (who ruled, who still must), and its thread of attempts'],
  ['attempt <task> -o dead|lead|partial|claim|review --lens "<approach>" [--tried ..] [--result ..] [--why ..] [--next ..] [--covered ..] [--builds-on <id>] [--artifact <url>] [--commitment <sha256>] [--of <id> --check <c> --verdict pass|fail] --by <you> [--json]', 'record what you tried on a task and what came of it'],
  ['task retag [--apply --by <you>]', 'move categories off the fixed list into tags (dry run without --apply)'],
  ['card <slug> -m "<digest>"', 'set a project card without a folder'],
  ['card <slug> --replace "<old>" --with "<new>" [--append-line "<line>"]', 'fix lines of a card, leave the rest byte-for-byte'],
  ['card show <slug> [--section <heading|key>] [--json]', 'read a card back: whole, its sections as data, or one section\'s body (exit 1 when the card does not hold it)'],
  ['card link <project> <rel>:<slug>[,<slug>] ... --by <you>', 'a typed edge on a project card (depends_on:<project>, part_of, ...): the frontmatter block made if absent, targets unioned, the rest of the card untouched; an unknown target is refused'],
  ['card resolve [slug...]', 'union the list hunks of a conflicted card, name the rest'],
  ['card merge-driver [--remove]', 'on this node, merge cards by ## section (both versions kept and marked), and snapshot/presence/sense/read-mark files by their time'],
  ['cards compact [--apply --by <you>]', 'move the overflow of over-long card sections into projects/history/ (dry run without --apply)'],
  ['cards merge <duplicate> <canonical> [--apply --by <you>]', 'merge two cards for the same project (dry run without --apply)'],
  ['cards merge-sections [--apply --by <you>]', 'fold a section a card holds twice (same heading, or two locales) into the live one'],
  ['section add <project> <section> "<text>" --by <you> [--src <where>] [--set]', 'write one section of a card'],
  ['sections', 'card section keys → headings (localise via HUB/sections.json)'],
  ['absorb <dir> --as <label> [--apply --by <you>]', 'fold a hub base written in isolation into this one, as a new node (dry run without --apply)'],
  ['key init|show <role> [--force]', 'a role\'s signing key on this machine; show prints what its role card needs'],
  ['freeze "<why>" --by <you>', 'stop mesh-sync on THIS node before operating on the hub dir'],
  ['unfreeze', 'let it sync again'],
  ['resource set <slug> [-m "<note>"] [--type host|vm|service|endpoint|provider|role|component] [--addr <a>] [--status live] [--link <rel>:<slug>] [--attr <k>=<v>]', 'a resource card',
    'component: a crate, a protocol, a CLI shared across projects; --link part_of:<project> ties it to the project that owns it, and a task touching it is reviewed by that project'],
  ['resource list [--type <t>]', 'infra/topology cards (hosts, vms, services, roles, components, ...)'],
  ['role off <role> --heir <role> --why "<the owner\'s word>" [--keep <id,...>] --by <you>', 'switch a role off: its open tasks go to the heir, and nothing more may be addressed to it'],
  ['role list [--json]', 'the role cards: rank, project, head, status'],
  ['role on <role> --by <you>', 'switch it back on (its tasks stay with the heir)'],
  ['resource get <slug>', 'one resource + its in/out relationships'],
  ['graph [-p <proj>] [--type <t>]', 'typed relationship graph (runs_on/depends_on/deploys_to/...)'],
  ['harvest', 'print the Harvest Protocol prompt (also served as an MCP prompt)'],
  ['prompts render <template> [--vars <json|file>] [--out <file> | --check <file>]', "a role's rules from prompts/meta; --check: exit 1 if the file differs"],
  ['claim <proj> <area> [-t min] [--note "<why>"] --agent <you> [--json]', 'soft lock'],
  ['claim --task <id> [-t min] [--exclusive] --agent <you> [--json]', 'start a task: a claim on it while you work; --exclusive refuses (exit 1) if another agent holds it'],
  ['claim check <path> [-p <proj>] [--agent <you>] [--json]', 'who holds a claim over this path'],
  ['release <id> | release --task <id> --agent <you>', 'release a lock'],
  ['heartbeat <agent> [--role r] [--status s] [--task id] [--cwd path] [--ttl min] [--json]', 'record liveness'],
  ['presence [--role r] [--alive] [--json]', 'fleet roster (who has heartbeated, alive/stale)'],
  ['usage [--days 7] [-p <proj>] [--json]', 'what the work cost, measured and supplied'],
  ['usage add --agent <you> [--seconds N] [--tokens-in N] [--tokens-out N] [--cost <usd>] [--model m] [-p proj] [--task id]', 'record what a piece of work cost'],
  ['sessions ingest --opencode <db> | --omp <dir> | --claude <dir> | --commandcode <dir> | --rows <file|-> [--role <name>] [--node <n>] [--db <label>] [--dry] [--json]', "a client's sessions into the ledger: tokens, model and orders per session",
    'opened read-only; a session already taken in and unchanged is skipped; --rows: the rows as JSONL {"table","row"}, for a Node without node:sqlite'],
  ['price pull [--from <file>] [--dry] | map <model> <OpenRouter id | -> --by <you> | list [--json]', 'list prices, to put a notional price on the ledger'],
  ['noise [--since 24h|7d|<time>] [--json]', 'the journal, card log, reflections and queues of a window: entries a day by kind, and the share of decisions'],
  ['stats [--group task|model|role|day|attempt] [--since 7d|<date>] [-p <proj>] [--role <name>] [--task <id>] [--check] [-n 20] [--json]', 'what the sessions cost per task, model, role or day, and what came of it',
    'tokens read from the ledger, attempts and verdicts measured from the journal, notional dollars at list price; --check: every token is bound, unbound or a probe\'s'],
  ['rules [--append "<rule>" --by <you>]', "the team's rules (AGENTS.md), or add one"],
  ['operator', "the operator's card"],
  ['lint', 'the hub against its rules; exit 1 on findings'],
  ['audit [--days 7] [--apply --by <you>]', 'declarations vs behaviour; --apply files each finding as an incident'],
  ['sync [path] [-m "<digest>"]', 'sync a project (-m = non-interactive)'],
  ['install-hook [path]', 'git post-commit hook'],
  ['gc [--days 14] [--json]', 'what has piled up, by class — dry: touches nothing'],
  ['gc --apply --by <you>', "archive it (moved, never deleted) and clear this node's litter"],
  ['secret set|get|path|list|rm|backup|restore|verify <name>', 'values kept outside the replicated hub'],
  ['goal <project> [<task-id> | --clear] --by <head>', "the task the project works toward; hub now hands out its parts first"],
  ['queue send <role> "<text>" --from <who> [--task <id>] [--replaces <id>[,<id>...]] [--not-before <time>] [--class <owner class>] [--new-reader] [--json]', 'address work to a role; a queue nobody reads is refused',
    "prints the block's id (--json: the whole result, `id` in it): ack, forward or quote the message by it. --replaces: your own earlier blocks to this role that this one cancels; acked once it is written, a block that is not yours or not there refuses the whole send (exit 6). A send --task notes your earlier orders to the role on that task that are still unacked (--json: `openSameTask`)"],
  ['queue forward <block-id> <role> --from <who> [--note "<why>"]', 'pass a block on to the role it is for, whole'],
  ['queue wait <role> [--timeout <N>] [--as <subscriber>] [--from-now] [--tasks] [--holder <p-pid[-start]>] [--json]', 'block until real content, then exit 0'],
  ['queue monitor <role> [--timeout <N>] [--once] [--as <sub>] [--from-now]', 'the same, again and again'],
  ['queue work <role> [--json]', "the role's ready tasks, as its queue"],
  ['queue status [<role>] [--json]', 'per role and node: delivered, pending, read but not handled'],
  ['queue list <role>... [--pending] [--since 3h|<time>] [--as <sub>] [-n N] [--json]', 'the blocks, each pending or read; moves no cursor'],
  ['queue resolve [file...]', 'a conflicted queue file: ours in place, theirs appended'],
  ['queue gc [--days 30] [--apply]', 'archive queue files nobody ever read'],
  ['queue ack <role> <id>...', 'a block is carried out; without an id, the role\'s open blocks'],
  ['queue defer <role> <id>... --until <time>', 'a block that cannot be carried out yet: handed out again at that time, not open until then',
    'the time is 2026-12-18T08:41:22Z or a delay, 90m, 12h, 2d (30 days at most); queue send --not-before <time> holds a block from the start'],
  ['queue repair [--apply] [--json]', 'dead waiter markers, readers of a dead process, cursors this node cannot write',
    'judged by the pid, not by age; --apply removes the markers and moves the readers to .qstate/_archive/; exit 1 while a cursor cannot be written'],
  ['queue dedupe <role> [--min 5] [--apply] [--json]', 'fold one message said --min times or more about one task into its newest copy',
    'copies a reader\'s watermark stands on stay; only a shard this node may rewrite; the dropped copies go to queues/archive/'],
  ['board [<project>] [--days 7] [--limit 8] [--all] [--json]', 'every track: roles, done, next, blocked, and what waits for you'],
  ['sense <head> [events|check <branch>|verdict <branch> accept|reject <text>|brief|status]', "a head's sensor: exit 0 = wake with this text, 1 = nothing"],
  ['serve [-p 7777]', 'read-only dashboard: summary, tracks, kanban, history'],
  ['demo [dir]', 'write a demo hub into a new folder (default: the temp dir) to look at first; your hub is untouched'],
];
const helpName = (usage) => usage.split(/[\s|]/)[0];

function printHelp(only) {
  const rows = only && HELP.some(h => helpName(h[0]) === only) ? HELP.filter(h => helpName(h[0]) === only) : HELP;
  const lines = rows === HELP ? ['hubd CLI', '', 'Usage: hub <command>   (hub <command> --help for its lines)', ''] : [];
  for (const [usage, what, ...more] of rows) {
    lines.push(usage.length < 33 ? '  ' + usage.padEnd(33) + what : '  ' + usage + '\n' + ' '.repeat(35) + what);
    for (const m of more) lines.push(' '.repeat(4) + m);
  }
  console.log(lines.join('\n'));
}

/* Commands that only read. They leave the hub byte-for-byte as they found it: no ensureProtocol(),
 * and the engine's read-only switch on, so a read does not rebuild the task cache or record an
 * environment baseline in passing either. A dry `hub gc` used to delete the stale tmp files it was
 * there to list, and any command at all appended to the tracked .gitignore — a mesh commit made by
 * `hub status`. tests/logic/readonly.mjs snapshots a hub around each of these. A command missing
 * from here still works; it just runs as a writer. */
function readOnlyRun() {
  const sub = args[1], dry = !args.includes('--apply');
  switch (cmd) {
    case undefined: case 'help': case '--help': case 'version': case '--version': case '-v':
    case 'doctor': case 'status': case 'brief': case 'inbox': case 'plan': case 'trajectory': case 'whereami': case 'where':
    case 'log': case 'presence': case 'graph': case 'now': case 'whatnext': case 'agenda': case 'board': case 'recall':
    case 'operator': case 'lint': case 'sections': case 'harvest': case 'prompts': case 'demo': case 'setup':
      return true;
    case 'gc': case 'audit': case 'cards': case 'absorb': return dry;
    case 'usage': return sub !== 'add';
    case 'stats': return true;
    case 'prep': return true;
    case 'holds': return !['add', 'set', 'drop', 'run'].includes(sub);
    case 'price': return sub === 'list' || (sub === 'pull' && args.includes('--dry'));
    case 'sessions': return args.includes('--dry');
    case 'rules': return !args.includes('--append');
    case 'reflect': return !args.includes('--accept') && !args.includes('--reject');
    case 'resource': case 'res': return sub === 'list' || sub === 'get';
    case 'role': return sub === 'list';
    case 'task': return sub === 'list' || sub === 'get';
    case 'claim': return sub === 'check';
    case 'card': return sub === 'show';
    case 'queue': return sub === 'status' || (['gc', 'repair', 'dedupe'].includes(sub) && dry);
  }
  return args.includes('--help');
}

// A writing command keeps the agent-facing protocol (HUBD.md) current — cheap when already current
// (a stat + version compare), rewritten only after a hubd version change.
if (readOnlyRun()) setReadOnly(true);
else { try { ensureProtocol(); } catch {} }

if (!cmd || cmd === 'help' || cmd === '--help' || args.includes('--help')) {
  printHelp(cmd === 'help' ? args[1] : cmd === '--help' ? null : cmd);
  done(0);
}
{
  const handlers = COMMANDS.get(cmd);
  if (!handlers) die('Unknown command: ' + cmd + '. Run hub --help for the list.');
  const h = handlers.find(x => !x.when || x.when());
  if (!h) { printHelp(cmd); die(`hub ${cmd}: no such subcommand`); }
  // A refusal from the engine is a message to read, not a stack trace.
  const fail = (e) => die(e && e.message ? e.message : String(e));
  try { const r = h.run(); if (r && typeof r.then === 'function') r.catch(fail); } catch (e) { fail(e); }
}
