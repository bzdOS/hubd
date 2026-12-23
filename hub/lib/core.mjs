import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { deliveries, DELIVERY, MAIL_LIMIT } from './mail.mjs';
import { renderHolds } from './holds.mjs';
import { CLAIMS, HUB, PROJ, VERSION, now, parseTs, slugify } from './base/env.mjs';
import { requireAuthor } from './base/guard.mjs';
import { atomicWrite, digestOf, readJson, withLock } from './base/fs.mjs';
import { gitBranch, sh } from './base/git.mjs';
import { RESERVED_CARDS, canonProject, cardHandoffs, namespaceHint, projectSlugSet, readCard } from './core/cards-read.mjs';
import { goalClosure, ownerRoles, projectGoal, projectLaws } from './core/rules-read.mjs';
import {
  activeClaims, areaPatterns, areasOverlap, claimsTouched, loadClaims, recentFiles, relTo, resolveContext, taskClaimArea, underRoot,
} from './core/claims-store.mjs';
import { ackEnvNotices, envChecks, shippedProtocol } from './core/env-checks.mjs';
import {
  cardStamp, collapseRepeats, daysSince, digestLag, journalEntries, journalSince, journalSinceMs, journalTail, lastJournalByProject,
} from './core/journal-read.mjs';
import { runPresence } from './core/presence-presence.mjs';
import { loadTasks } from './core/tasks-store.mjs';
import { isReviewHeld, reviewHoldError, reviewState } from './core/tasks-review-state.mjs';
import { taskDossier } from './core/tasks-dossier.mjs';
import { runTaskGet, runTaskList } from './core/tasks-commands.mjs';
import { HOLD_TAGS, byUrgency, claimedTaskIds, isOwnerTask, nobodysWork } from './core/views-next.mjs';
import { runReview } from './core/audit-review.mjs';
import { ensureProtocol } from './core/env-sync.mjs';

export { privatePatternsDeclared, queueReaderConflicts, runLint, validPatterns } from './core/audit-lint.mjs';
export { runAudit } from './core/audit-audit.mjs';
export { runReview } from './core/audit-review.mjs';
export { ensureProtocol, harvestPrompt, runSync } from './core/env-sync.mjs';
export {
  HOLD_NOT_NOW, rulesFilePath, runGoal, runHoldSet, runHolds, runHoldsRun, runHoldsRunAll, runLaw, runLawRetire, runOperatorGet, runPromote,
  runReflect, runRoleOff, runRoleOn, runRules,
} from './core/rules-commands.mjs';
export { runCardLink, runGraph, runResourceGet, runResourceList, runResourceSet } from './core/graph-resources.mjs';
export { runCardSet, runCardShow, runSectionAdd } from './core/cards-commands.mjs';

export { REPORT_REPEAT_MS, resolveTaskRef, runReport, setReportDelivery, setReportOpenBlocks, setReportReplyAck } from './core/report-report.mjs';
export { NO_ROTATE, cardLimits, editSection, keptWhole, rotateCardOverflow } from './core/cards-edit.mjs';

export {
  cardLogAppend, cardTrace, cardTraceText, journalAppend, journalAppendPrivate, reflectAppendLocal, touchPresenceIfOwner,
} from './core/journal-write.mjs';
export {
  HEARTBEAT_STATES_RE, PRESENCE_SNAPSHOT_MS, QUEUE_BLOCK_RE, heartbeatState, liveMeshNodes, loadPresence, newestStampMs, nodeKey, presenceAlive,
  presencePath, presenceSnapshotPath, presenceSnapshots, readPresenceRecord, refreshPresenceSnapshot, runHeartbeat, runPresence, shardHold,
  writePresenceSnapshot,
} from './core/presence-presence.mjs';
export {
  ATTEMPTS_NOTE, ATTEMPT_OUTCOMES, REVIEW_CHECKS, REVIEW_VERDICTS, attemptStanding, cmpVersion, foldTasks, loadTasks, rebuildTaskCache, stampAfter,
  writerVersions,
} from './core/tasks-store.mjs';
export {
  CLOSE_WHY_MIN, SWEEP_CLOSE, TASK_CATS, acceptBashOnly, acceptBashOnlyWhy, acceptMuteTail, acceptMuteWhy, normalizeCat, resolveDeadline,
} from './core/tasks-fields.mjs';
export {
  REVIEW_TEXT_MAX, adjacencyContext, isReviewHeld, reviewHash, reviewHoldError, reviewRulers, reviewState, reviewView, taskAdjacency,
} from './core/tasks-review-state.mjs';
export { loopLimits, prepLimits, taskDossier } from './core/tasks-dossier.mjs';
export { reviewSensorInput, runAttemptAdd, runPrep, runTaskAdd, runTaskGet, runTaskList, runTaskPrep, runTaskReview } from './core/tasks-commands.mjs';
export { runTaskRetag, runTaskUpdate } from './core/tasks-update.mjs';
export {
  byUrgency, claimedTaskIds, eligibleOpen, isHeldTask, isOwnerTask, nobodysWork, ownerWaiting, pickForRole, runAgenda, runNext, stoodDownTasks,
} from './core/views-next.mjs';

export {
  CONFLICT_RE, MOVED_MARK, RESERVED_CARDS, buildGraph, canonProject, cardHandoffs, cardPath, cardSections, extractLinks, findProjectDuplicates,
  handoffAgent, handoffOf, hasHeading, isPlaceholder, liveHeading, markerFiles, modeClass, modeOf, namespaceHint, projectAliases, projectCards,
  projectSlugSet, readCard, readResource, renderHandoff, resourcePath, sectionBody, sectionHeadings, sectionsConfig,
} from './core/cards-read.mjs';
export {
  LAWS_WARN_BYTES, goalClosure, goalsOf, headConf, lawFor, lawsLimit, ownerRoles, projectGoal, projectHeadFor, projectLaws, refuseOffRole,
  roleOffState, roleRegistry, rulesConfig,
} from './core/rules-read.mjs';
export { activeClaims, areaPatterns, areasOverlap, claimsTouched, loadClaims, resolveContext, taskClaimArea } from './core/claims-store.mjs';
export {
  HUB_GITIGNORE, ackEnvNotices, clearEnvObservation, commonsProtocol, ensureGitignored, ensureLocalIgnores, envChecks, envObservations, freezeFile,
  gitignoreMissing, protocolChanges, readFreeze, recordEnvObservation, sectionHashes, staleEnvSessions, trackedNodeLocal, unignoredNodeLocal,
} from './core/env-checks.mjs';
export {
  cardLogEntries, cardLogFile, cardStamp, collapseRepeats, daysSince, digestLag, journalEntries, journalFileEndMs, journalFiles, journalNodeOf,
  journalSince, journalSinceMs, journalTail, lastDecisionByProject, lastJournalByProject, lastWriteByNode, refMatches, reflectEntries,
  reflectLocalEntries, reflectLocalFile, sinceToMs, sparklineData, taskEventFiles, taskEventNodeOf,
} from './core/journal-read.mjs';

export {
  CLAIMS, HISTORY, HUB, HUB_VIA, JOURNAL, JOURNAL_NODE, PRESENCE, PROJ, RESOURCES, TASKS, TASK_EVENTS, TASK_ID_PREFIX, VERSION, commonsTenants,
  ensureHubDirs, escRe, isCommons, isReadOnly, machineName, now, parseTs, setHubBase, setReadOnly, slugify, tenantKey,
} from './base/env.mjs';
export { PROSE_RULE, assertNoLeak, assertProse, cargoIn, envLimit, leakIn, requireAuthor, setAuthorTransport } from './base/guard.mjs';
export {
  acquireLock, appendHistory, atomicWrite, digestOf, historyFiles, readJson, releaseLock, rotateSegment, segmentBytes, shareMode, withLock,
} from './base/fs.mjs';
export { gitBranch, gitDiffSummary, gitFacts, hubGit, projectMetrics, sh } from './base/git.mjs';
export { OUTPUT_BUDGET_CHARS, PRESET, capOutput } from './base/output.mjs';

export function runStatus(a = {}) {
  const staleDays = a.staleDays ?? 7;
  const lastJournal = lastJournalByProject();
  const db = loadTasks();
  let files = []; try { files = fs.readdirSync(PROJ).filter(f => f.endsWith('.md') && !RESERVED_CARDS.has(f.replace(/\.md$/, ''))); } catch {}
  const projects = files.map(f => {
    const c = fs.readFileSync(path.join(PROJ, f), 'utf8');
    const digest = (digestOf(c) || '').slice(0, 300);
    // hub_card_set cards write `- set:`, not `- synced:` — they used to show '?' here
    // (and never count as stale in runBrief). Either timestamp is a last touch.
    const synced = (c.match(/- (?:synced|set): ([^\n]+)/) || [])[1] || '?';
    const slug = f.replace('.md', '');
    const openTasks = db.tasks.filter(t => t.project === slug && t.status === 'open').length;
    // Extract auto-detected metrics from Facts (auto) section
    const version = (c.match(/- version: ([^\n]+)/) || [])[1] || null;
    const tests = (c.match(/- tests: ([^\n]+)/) || [])[1] || null;
    const sinceSync = (c.match(/- since last sync: ([^\n]+)/) || [])[1] || null;
    const p = { project: slug, synced, digest, openTasks };
    if (version) p.version = version;
    if (tests) p.tests = tests;
    if (sinceSync) p.sinceSync = sinceSync;
    // `synced` is the whole display string ("<ts> by <author>") — parse the timestamp out
    // of it, or parseTs sees "2026-06-26T09:42 by dev-desk", returns NaN, and the lag check
    // silently never fires (it did exactly that until this line existed).
    const syncedTs = (synced.match(/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?/) || [])[0] || null;
    const lag = digestLag(syncedTs, lastJournal[slug], staleDays);
    if (lag) p.digestStale = lag;
    return p;
  });
  return { projects, recentJournal: journalTail(null, 10) };
}

export function runGet(a) {
  const canon = canonProject(a.project);
  const card = readCard(a.project) || (canon !== slugify(a.project) ? readCard(canon) : null);
  // A miss used to dead-end at "run hub_sync", even when the name existed perfectly well in
  // the RESOURCE namespace (a service card did) or differed from a real card by a suffix. The
  // caller is not wrong about the name — it is looking in the wrong namespace, and only this
  // function can see that.
  if (!card) throw new Error('no card for: ' + a.project + '. ' + namespaceHint(a.project));
  const set = projectSlugSet(a.project);   // a lock taken under the old slug still locks this project
  const claimsDb = loadClaims();
  return { card, journal: journalTail(a.project, 15), claims: activeClaims(claimsDb.claims).filter(c => set.has(slugify(c.project))) };
}

export function runSearch(a) {
  const q = String(a.query || '').toLowerCase();
  if (!q) throw new Error('empty query');
  const hits = [];
  let cards = []; try { cards = fs.readdirSync(PROJ).filter(f => f.endsWith('.md')); } catch {}
  for (const f of cards) {
    const c = fs.readFileSync(path.join(PROJ, f), 'utf8');
    c.split('\n').forEach((line, i) => {
      if (line.toLowerCase().includes(q)) hits.push({ where: f + ':' + (i + 1), line: line.trim().slice(0, 200) });
    });
  }
  for (const e of journalEntries()) {
    if ((e.text || '').toLowerCase().includes(q))
      hits.push({ where: 'journal ' + e.ts + ' [' + e.project + '/' + e.agent + ']', line: e.text.slice(0, 200) });
  }
  // Every hit, uncut. This used to slice to 40 here, BEFORE the server's capOutput ran — so the
  // cap saw a list already at its limit, wrote no `truncated`, and `full:true` had nothing to
  // restore. 106 matches came back as 42 with nothing saying so (task maple-82). The
  // per-tool plan in index.mjs is the one place that trims, and the one place that says it did.
  return { query: a.query, hits, total: hits.length };
}

/* `project` as a slug, a comma-separated list or an array → a Set of slugs, or null for "all". */
export function projectFilter(p) {
  const list = Array.isArray(p) ? p : String(p ?? '').split(',');
  // Blanks go BEFORE slugify: slugify('') is not '' (it names the fallback project), and one
  // blank would have turned "no filter" into "only the fallback project" — zero hits, silently.
  const set = new Set(list.map(x => String(x ?? '').trim()).filter(Boolean).map(slugify));
  return set.size ? set : null;
}
export function presenceHere({ root = null, project = null, aliveOnly = true, local = true } = {}) {
  const slug = project ? slugify(project) : null;
  let list = runPresence({ aliveOnly, local }).agents;
  if (root) list = list.filter(r => underRoot(r.cwd, root));
  if (slug) list = list.filter(r => r.cwd && resolveContext(r.cwd, { local }).project === slug);
  return list.map(({ agent, role, status, task_id, cwd, last_seen, observedOn, alive }) =>
    ({ agent, role, status, task_id, cwd, last_seen, observedOn, alive }));
}

/* hub_context is the call the protocol says to make FIRST, and it was the one read that never
 * warned: it handed back a digest four months behind the project's own journal with no date and
 * no flag, while hub_status and hub_brief flagged the same card (task maple-78). The same
 * call said nothing about the other session editing the same checkout, which its caller then
 * found by file mtimes. So: the digest's age and the same stale verdict the other tools use,
 * a hint for the one-line fix when the project was only guessed, who else is heartbeating under
 * this root, and the last few journal lines — enough to resume from state after a compaction
 * without grepping the repository. */
/* ── Project memory: memory/<project>/*.md ──
 * A team keeps what it has learned about a project as notes in the hub directory, one fact or one
 * rule to a file, with an INDEX.md that lists them. The files are plain markdown with a frontmatter
 * block (name, description) and a body. The hub only READS them, and only when the directory is
 * there: a hub with no memory/ answers as it always did. Nothing here writes, renames or reorders
 * a note; the notes are the team's, the hub makes them findable (hub_recall) and says where they
 * are (hub_context). A note is a standing rule, not an observation, so it carries no date and is
 * never stale by age. */
export const MEMORY_INDEX = 'INDEX.md';
const MEMORY_NOTE_MAX = 65536;       // bytes of one note that recall reads; the rest is not indexed
function memoryDirs(only = null) {
  let names = [];
  try { names = fs.readdirSync(path.join(HUB, 'memory'), { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.')); } catch { return []; }
  return names.map(d => d.name).sort().filter(n => !only || only.has(slugify(n)))
    .map(n => ({ project: n, dir: path.join(HUB, 'memory', n) }));
}
function memoryFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(f => f.isFile() && f.name.endsWith('.md') && f.name !== MEMORY_INDEX).map(f => f.name).sort();
  } catch { return []; }
}
/** A note split into its frontmatter `description` and its body. A file with no frontmatter is all body. */
export function parseMemoryNote(text) {
  const t = String(text || '').replace(/^\uFEFF/, '');
  const m = t.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { name: '', description: '', body: t.trim() };
  const field = (k) => {
    const l = m[1].split(/\r?\n/).find(x => new RegExp('^' + k + ':').test(x));
    return l ? l.replace(/^[^:]*:\s*/, '').trim().replace(/^(["'])(.*)\1$/, '$2') : '';
  };
  return { name: field('name'), description: field('description'), body: t.slice(m[0].length).trim() };
}
/** Every note of the hub's memory/ (of the projects in `only`, a Set of slugs, when given), read. */
export function memoryNotes(only = null) {
  const out = [];
  for (const { project, dir } of memoryDirs(only)) {
    for (const f of memoryFiles(dir)) {
      const file = path.join(dir, f);
      let raw; try {
        const fd = fs.openSync(file, 'r');
        try { const buf = Buffer.alloc(MEMORY_NOTE_MAX); raw = buf.subarray(0, fs.readSync(fd, buf, 0, MEMORY_NOTE_MAX, 0)).toString('utf8'); } finally { fs.closeSync(fd); }
      } catch { continue; }
      out.push({ project, file, ...parseMemoryNote(raw) });
    }
  }
  return out;
}
/** Where a project's memory is, or null when it has none: `{dir, index, notes}`, `index` null when the
 *  directory has no INDEX.md, `notes` the count of the notes (the index is not one). An alias finds it. */
export function projectMemory(project) {
  const set = projectSlugSet(project);
  const found = memoryDirs(set)[0];
  if (!found) return null;
  const idx = path.join(found.dir, MEMORY_INDEX);
  return { dir: found.dir, index: fs.existsSync(idx) ? idx : null, notes: memoryFiles(found.dir).length };
}

export function runContext(a) {
  const cwd = a && a.cwd;
  if (!cwd) throw new Error("cwd required — pass the CALLING agent's own absolute working directory (the hubd process's cwd is not reliable)");
  const local = a.local !== false;
  const ctx = resolveContext(cwd, { local });
  if (ctx.guessed) ctx.hint = `guessed from the folder name — write ${path.join(ctx.root, '.hubd')} with one line "${ctx.project}" to make it certain`;
  if (!ctx.project) return { ...ctx, digest: null, laws: [], openTasks: [], activeClaims: [], journalTail: [], handoffs: [], presenceHere: presenceHere({ root: ctx.root }) };
  const card = readCard(ctx.project);
  const digest = card ? (digestOf(card) || '').slice(0, 300) : null;
  const { at: digestSetAt, by: digestSetBy } = cardStamp(card);
  const digestAgeDays = digestSetAt ? daysSince(digestSetAt) : null;
  const digestStale = digestLag(digestSetAt, lastJournalByProject()[ctx.project], a.staleDays ?? 7);
  const claimsDb = loadClaims();
  /* The order is by how often a field changes, the steadiest first. A model that keeps the prompt
   * it has read reuses it up to the first byte that differs, and this answer opens every session:
   * a field that changes on every call (who is here, files touched) placed first made the whole
   * answer new each time. Days old and stale change daily, tasks and claims hourly, the journal
   * with every report, presence and files touched on every call. */
  return {
    ...ctx,
    digest, digestSetAt, digestSetBy,
    // The rules this project's head accepted (runLaw): every role of it works by them.
    laws: projectLaws(ctx.project).map(l => l.rule),
    // the team's notes on this project, when the hub directory keeps any (memory/<project>/)
    ...(projectMemory(ctx.project) ? { memory: projectMemory(ctx.project) } : {}),
    digestAgeDays,
    ...(digestStale ? { digestStale } : {}),
    openTasks: runTaskList({ project: ctx.project, status: 'open' }).tasks,
    activeClaims: activeClaims(claimsDb.claims).filter(c => c.project === ctx.project),
    journalTail: journalTail(ctx.project, a.journalTail ?? 5),
    // Where each agent's work stands, with its age in hours: the caller's own whole, the others cut.
    handoffs: contextHandoffs(card, a.agent, a.handoffs ?? 6, a.handoffText ?? 600),
    presenceHere: presenceHere({ root: ctx.root, project: null }),
    // "You are already editing somebody's zone": live claims (not the caller's, when it says who
    // it is) whose glob covers a file changed in this checkout in the last half hour. Needs the
    // checkout's own disk, so a remote transport says it did not look rather than answering "none".
    claimsTouched: local
      ? claimsTouched({ root: ctx.root, project: ctx.project, agent: a.agent || null, minutes: a.recentMinutes ?? 30 })
      : { touched: [], recentFiles: 0, capped: false, minutes: a.recentMinutes ?? 30,
          note: 'not checked: this server cannot see your checkout — run `hub claim check <path>` locally' },
  };
}

/* The caller's own handoff first and whole, since resuming from it is what a session start is
 * for; then the newest `n` of the others, each cut to `chars` with `cut` saying how long the whole
 * is (`hub card show <slug> --section "Handoff <agent>"` reads it). */
function contextHandoffs(card, agent, n, chars) {
  const me = String(agent || '').trim().toLowerCase();
  const all = card ? cardHandoffs(card) : [];
  const mine = (h) => me && h.agent.toLowerCase() === me;
  return [...all.filter(mine).map(h => ({ ...h, own: true })),
    ...all.filter(h => !mine(h)).slice(0, Math.max(0, n))
      .map(h => h.text.length > chars ? { ...h, text: h.text.slice(0, chars), cut: h.text.length } : h)];
}

/* "Where am I" for a shell: hub_context plus the git-side inventory an agent otherwise rebuilds
 * by hand after a compaction — and gets wrong. The findings live in commit subjects (a session
 * re-discovered one committed under a subject that named it); "does this already exist" lives in
 * the untracked list (a script sat there while a second one was written); another session in the
 * same tree shows first in fresh mtimes. Read-only, no network, bounded: git calls carry the
 * 8-second cap `sh` always had, the walk the cap recentFiles has. A project's own registers are
 * not the engine's business — the second line of the `.hubd` marker names a local script, and it
 * runs last, with its output capped (task maple-74). */
export function runWhereAmI(a = {}) {
  const cwd = a.cwd || process.cwd();
  const ctx = runContext({ cwd, agent: a.agent, staleDays: a.staleDays, journalTail: a.journalTail ?? 8, recentMinutes: a.recentMinutes ?? 30 });
  const root = ctx.root;
  const out = { ...ctx, git: null, localInventory: null };
  if (root && fs.existsSync(path.join(root, '.git'))) {
    const firstLine = (f) => {
      try { return (fs.readFileSync(path.join(root, f), 'utf8').split('\n').find(l => l.trim()) || '').trim().slice(0, 100); } catch { return ''; }
    };
    const untracked = sh('git status --porcelain', root).split('\n').filter(l => l.startsWith('?? ')).map(l => l.slice(3).trim())
      .slice(0, 30).map(f => ({ file: f, firstLine: f.endsWith('/') ? '(directory)' : firstLine(f) }));
    const stat = sh('git diff --stat', root).split('\n').filter(Boolean);
    out.git = {
      branch: gitBranch(root),
      commits: sh(`git log --format='%h %s' -n ${Math.max(1, parseInt(a.commits ?? 8, 10) || 8)}`, root).split('\n').filter(Boolean),
      dirty: stat.length ? stat[stat.length - 1].trim() : 'clean',
      dirtyFiles: stat.slice(0, -1).map(l => l.trim()).slice(0, 20),
      untracked,
      recent: recentFiles(root, a.recentMinutes ?? 30).files.slice(0, 20),
    };
  }
  if (ctx.inventory && root) {
    const script = path.isAbsolute(ctx.inventory) ? ctx.inventory : path.join(root, ctx.inventory);
    if (fs.existsSync(script)) {
      let text = '';
      // No shell: the path comes from a file in the repository, and JSON-style double quotes do not
      // stop a shell from expanding $(...) or backticks inside them. The bound only stops a script
      // that hangs: 5 s killed a one-line echo on a loaded machine, so it is 30 s.
      try { text = execFileSync(script, [], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }); }
      catch (e) { text = String((e && e.stdout) || '') + (e && e.stderr ? '\n[stderr] ' + String(e.stderr).slice(0, 500) : '') + (e && e.killed ? '\n[inventory script exceeded 30 s and was stopped]' : ''); }
      out.localInventory = { script: ctx.inventory, output: String(text).slice(0, 4000), truncated: String(text).length > 4000 };
    } else out.localInventory = { script: ctx.inventory, missing: true };
  }
  return out;
}
export { renderHolds };

export function runBrief(a = {}) {
  const hours = a.hours ?? 48;
  const staleDays = a.staleDays ?? 7;
  const nowMs = Date.now();
  const todayPlus3 = new Date(nowMs + 3 * 86400000).toISOString().slice(0, 10);

  const db = loadTasks();
  const tasksOpen = db.tasks.filter(t => t.status === 'open').sort(byUrgency(todayPlus3));

  const journalRecent = collapseRepeats(journalSince(hours));

  const staleCards = [];
  // Two different silences, deliberately reported apart: staleCards = nobody touched this
  // card in N days (it may still be true — the project could be dormant); staleDigests =
  // the project kept WORKING and its card did not follow, which is the one that misleads.
  const staleDigests = [];
  const lastJournal = lastJournalByProject();
  try {
    for (const f of fs.readdirSync(PROJ).filter(f => f.endsWith('.md') && !RESERVED_CARDS.has(f.replace(/\.md$/, '')))) {
      const c = fs.readFileSync(path.join(PROJ, f), 'utf8');
      const synced = cardStamp(c).at;   // card-set cards go stale too
      if (synced) {
        const project = f.replace('.md', '');
        const daysAgo = daysSince(synced, nowMs);
        if (daysAgo >= staleDays) staleCards.push({ project, synced, daysAgo });
        const lag = digestLag(synced, lastJournal[project], staleDays);
        if (lag) staleDigests.push({ project, synced, ...lag });
      }
    }
  } catch {}
  staleDigests.sort((x, y) => y.daysBehind - x.daysBehind);

  const claimsDb = loadClaims();
  return {
    tasksOpen, journalRecent, staleCards, staleDigests, activeClaims: activeClaims(claimsDb.claims),
    // work nobody holds, apart from the list where it sat unseen: see nobodysWork
    ...(({ unowned, deadlocks }) => ({ unowned, deadlocks }))(nobodysWork(db.tasks, { nowMs, claimed: claimedTaskIds() })),
    // The audit rides here rather than waiting to be called — see runReview. `queues` arrives from
    // the caller (index.mjs/cli.mjs already compute the rows for the queue section).
    review: runReview({ queues: a.queues, limit: a.reviewLimit, local: a.local }),
    generated: now(),
  };
}

/* ── Onboarding / what's-new ── */

// One-time orientation for an agent that has never worked with this hub before.
// Reuses the shipped protocol.md — the same source ensureProtocol() materializes
// into HUBD.md — so there is exactly one copy of "how hubd works" to keep in
// sync, never a duplicate onboarding text that quietly drifts from it.
/* mode "short" (default): the channel table, the author rule, the session ritual and the list of
 * everything else — under 600 words. The full manual is ~4000 words and the protocol says to call
 * this FIRST, so an agent re-orienting after a compaction "just in case" paid the most expensive
 * call of its day for text it had already read (task maple-83). Cut from the same file, not
 * a second copy that would drift: the table is the first table under "## Channels", the author rule
 * is its own "###", the ritual its own "##". mode "full" is the whole document, as before. */
function protocolSlice(body, heading, { firstBlockOnly = false } = {}) {
  const lines = body.split('\n');
  const start = lines.findIndex(l => l.trim() === heading.trim());
  if (start === -1) return '';
  const level = heading.match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+) /);
    if (m && m[1].length <= level) { end = i; break; }
  }
  let sec = lines.slice(start, end);
  if (firstBlockOnly) {
    // heading, blank, then the first table plus the paragraph right after it
    const out = [sec[0], ''];
    let i = 1; while (i < sec.length && !sec[i].trim()) i++;
    while (i < sec.length && sec[i].startsWith('|')) out.push(sec[i++]);
    out.push('');
    while (i < sec.length && !sec[i].trim()) i++;
    while (i < sec.length && sec[i].trim()) out.push(sec[i++]);
    sec = out;
  }
  return sec.join('\n').replace(/\s+$/, '');
}
export function runOnboarding(a = {}) {
  ensureProtocol();
  const body = shippedProtocol();
  if (body == null) return { ok: false, error: 'protocol.md not found in this hubd install' };
  const mode = String(a.mode || 'short');
  if (mode === 'full') return { ok: true, version: VERSION, mode, protocol: body };
  if (mode !== 'short') throw new Error(`mode: "${mode}" is not "short" or "full"`);
  const sections = body.split('\n').filter(l => /^## /.test(l)).map(l => l.replace(/^## /, ''));
  const channels = protocolSlice(body, body.split('\n').find(l => /^## Channels/.test(l)) || '## Channels', { firstBlockOnly: true });
  const author = protocolSlice(body, '### Say who you are — every write needs an author');
  const ritual = protocolSlice(body, '## Session ritual');
  const recovering = protocolSlice(body, '## Recovering after compaction').split('\n').slice(0, 4).join('\n') +
    '\n(five steps — full manual)';
  const short = [
    '# How to work with this hub — the short version',
    '',
    channels, '', author, '', ritual, '', recovering,
    '',
    '## The rest of the manual — mode:"full", or HUBD.md',
    '',
    ...sections.map(s => '- ' + s),
  ].join('\n');
  return { ok: true, version: VERSION, mode, protocol: short, sections,
    hint: 'This is the short orientation (channels, author rule, ritual, recovery). Everything else is one call away: hub_onboarding({mode:"full"}) — or read HUBD.md in the hub, it is the same text.' };
}

const checkinsFile = () => path.join(HUB, '.checkins.json');
function readCheckins() { return readJson(checkinsFile(), {}); }
function writeCheckins(obj) { try { atomicWrite(checkinsFile(), JSON.stringify(obj, null, 1)); } catch {} }

// Personalized "what did I miss" — delta since THIS agent's own last
// hub_whatsnew call, backed by journalSince(). A never-seen agent has no prior
// checkpoint to diff against, so its first call falls back to a plain window
// (default 24h). Per-agent checkpoints live in .checkins.json (gitignored by
// ensureProtocol since 0.9.15 — it was tracked in a real hub before that,
// per-node like .qstate/ — never mesh-synced, so it never merge-conflicts).
// Checkpoints store full-precision ISO (not now()'s minute-granularity, used
// for human-facing journal entries) — two hub_whatsnew calls in the same
// minute would otherwise both floor to the same instant and re-deliver the
// same entry, since journal timestamps are minute-granular too.
export function runWhatsNew(a = {}) {
  const author = requireAuthor(a.agent, 'agent');
  const fallbackHours = a.hours || 24;
  const checkins = readCheckins();
  // Key the checkpoint on the SESSION, not on the author label. The label names the
  // function being performed ("dev", then "reviewer"), and several functions travel
  // one trajectory — so keying on it means that reporting under a new label loses the
  // checkpoint, falls back to the 24h window and re-delivers everything already seen.
  // The session id is supplied by the transport, which knows its own process; when it
  // is absent (CLI, unknown client) the author is the key and nothing changes.
  const key = a.session || author;
  const lastSeen = checkins[key] || null;
  // No artificial minimum window: two calls seconds apart should see near-zero
  // new entries, not get padded back out to a 36s+ floor that re-delivers what
  // the previous call already returned. Only guard against negative (clock
  // skew) making the cutoff run ahead of now.
  const nowMs = Date.now();
  const hoursBack = (iso) => Math.max((nowMs - parseTs(iso).getTime()) / 3600000, 0);
  /* since: "checkpoint" (default) | "session" | an ISO time.
   * The checkpoint answers "what did I miss since my last call" — right after a night away and
   * useless right after a context compaction, which is the way a fleet session actually returns:
   * the same session, the same checkpoint, and everything it wrote itself lies BEFORE it. The
   * server's own instruction sent returning agents here and they got zero on their own topic
   * (task maple-84). "session" starts at the earliest of this key's first check-in and the
   * author's first journal line today — heartbeats keep no history, so that is the honest
   * approximation of "since this session began". */
  const sinceArg = String(a.since || 'checkpoint').trim();
  const firstKey = 'first:' + key;
  if (!checkins[firstKey]) checkins[firstKey] = new Date(nowMs).toISOString();
  let hours, sinceMode = 'checkpoint', sinceAt = lastSeen;
  if (sinceArg === 'session') {
    sinceMode = 'session';
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const firstToday = journalSince(hoursBack(today + 'T00:00:00Z')).filter(e => e.agent === author).map(e => e.ts).sort()[0] || null;
    const starts = [checkins[firstKey], firstToday].filter(Boolean).map(t => parseTs(t).getTime());
    sinceAt = new Date(Math.min(...starts)).toISOString();
    hours = hoursBack(sinceAt);
  } else if (sinceArg !== 'checkpoint') {
    if (!Number.isFinite(parseTs(sinceArg).getTime())) throw new Error(`since: "${sinceArg}" is not "checkpoint", "session" or an ISO time`);
    sinceMode = 'time'; sinceAt = sinceArg; hours = hoursBack(sinceArg);
  } else {
    hours = lastSeen ? hoursBack(lastSeen) : fallbackHours;
  }
  // `project` narrows the delta to the projects named; an agent sitting in one project got six
  // entries from three others and none from its own (task maple-77).
  const only = projectFilter(a.project);
  const raw = sinceMode === 'checkpoint' ? journalSince(hours) : journalSinceMs(parseTs(sinceAt).getTime());
  const entries = collapseRepeats(raw.filter(e => !only || only.has(slugify(String(e.project || '')))));
  checkins[key] = new Date(nowMs).toISOString();
  writeCheckins(checkins);
  // A fresh checkpoint and an empty delta is the compaction signature, not "nothing happened".
  const compactionHint = sinceMode === 'checkpoint' && lastSeen && hours < 1 && entries.length === 0
    ? `your checkpoint is ${Math.round(hours * 60)} min old and nothing is new since it — if you are resuming after a context compaction, ` +
      `call again with since:"session" for everything this session wrote, or read the card: hub_context({cwd}) / hub log <slug>`
    : undefined;
  // "What did I miss" is the right place for "and what does this environment need":
  // it is the tool a returning agent calls, and the protocol tells it to. Acknowledged
  // per session, so a protocol change is announced once and not on every check-in —
  // and the OTHER session on this host still hears it.
  // Over HTTP there is no session (the server's own would be every caller's), so the agent is.
  const envKey = a.session || (a.transport === 'http' ? 'agent:' + author : null);
  const env = envChecks({ session: envKey, transport: a.transport });
  ackEnvNotices(envKey);
  return {
    agent: author, since: sinceAt, sinceMode, firstCheckin: !lastSeen,
    ...(only ? { project: [...only] } : {}),
    windowHours: Math.round(hours * 10) / 10,
    newEntries: entries.length,
    entries: entries.slice(0, 50),
    ...(compactionHint ? { hint: compactionHint } : {}),
    ...(env.items.length ? { environment: env.items, environmentTotal: env.total } : {}),
    // Same passenger as in runBrief: an agent that returns to work sees what the hub's own rules
    // say is wrong, without anyone having to remember to ask (see runReview).
    review: runReview({ queues: a.queues, limit: a.reviewLimit, local: a.local }),
  };
}

// "What needs a decision" — distilled from hubd's OWN data (journal/tasks/claims),
// not from scraping agent terminals. Sharper than hub_brief: not "everything in the
// last 48h" but exactly the items where a human/owner has to act — blocked reports,
// overdue and unassigned open tasks, and claim locks whose TTL expired but were never
// released (stale locks that block other agents). Empty across the board = nothing to do.
export function runInbox(a = {}) {
  const hours = a.hours ?? 72;
  const today = new Date().toISOString().slice(0, 10);
  const db = loadTasks();
  const open = db.tasks.filter(t => t.status === 'open');

  const overdue = open.filter(t => t.deadline && t.deadline < today)
    .map(t => ({ id: t.id, project: t.project, deadline: t.deadline, assignee: t.assignee || null, text: (t.text || '').slice(0, 120) }));
  const unassigned = open.filter(t => !t.assignee)
    .map(t => ({ id: t.id, project: t.project, importance: t.importance, text: (t.text || '').slice(0, 120),
      ...(isReviewHeld(t) ? { awaitingReview: reviewState(t).waiting } : {}) }));
  // open tasks the projects they touch have not all ruled on: not ready work, listed apart
  const awaitingReview = open.filter(isReviewHeld)
    .map(t => ({ id: t.id, project: t.project, waiting: reviewState(t).waiting, text: (t.text || '').slice(0, 120) }));

  const blocked = journalSince(hours).filter(e => e.kind === 'blocked')
    .map(e => ({ ts: e.ts, project: e.project, agent: e.agent, text: (e.text || '').slice(0, 200) }));

  // Entries addressed to a role: when the caller provides their role, surface entries
  // where `to` matches that role or 'fleet'. This is how a head's signal ("windows done,
  // NAT can close") reaches the orchestrator without them having to scan the full journal.
  const role = a.agent || a.role || undefined;
  const addressed = role ? journalSince(hours).filter(e => e.to && (e.to === role || e.to.includes(role) || e.to === 'fleet'))
    .map(e => ({ ts: e.ts, project: e.project, agent: e.agent, to: e.to, text: (e.text || '').slice(0, 200) })) : [];

  const claims = loadClaims().claims;
  const live = new Set(activeClaims(claims).map(c => `${c.project}\0${c.area}\0${c.agent}`));
  const staleClaims = claims
    .filter(c => (c.ttlMin ?? 240) !== 0 && !live.has(`${c.project}\0${c.area}\0${c.agent}`))
    .map(c => ({ project: c.project, area: c.area, agent: c.agent, since: c.since, ttlMin: c.ttlMin ?? 240 }));

  const counts = { blocked: blocked.length, overdue: overdue.length, unassigned: unassigned.length, staleClaims: staleClaims.length, addressed: addressed.length, ...(awaitingReview.length ? { awaitingReview: awaitingReview.length } : {}) };
  return { counts, empty: Object.values(counts).every(n => n === 0), blocked, overdue, unassigned, ...(awaitingReview.length ? { awaitingReview } : {}), staleClaims, addressed, windowHours: hours, generated: now() };
}

// Deterministic dependency-graph planner over tasks' depends_on — the "probable
// trajectory" as a critical PATH, not an ML forecast. Kahn topo-layers (what's
// doable now vs unlocked-later), longest dependency chain (the critical path that
// bounds ordering), and cycle detection (auto-populated deps can loop). Weight is
// task-count for now; honest per-task durations (→ weighted critical path) come
// once logd records them (#193). ids may be bare numbers or node-scoped ("pine-3").
export function runTrajectory(a = {}) {
  const proj = a.project ? slugify(a.project) : null;
  const all = loadTasks().tasks;
  const byId = new Map(all.map(t => [String(t.id), t]));
  const open = all.filter(t => t.status === 'open' && (!proj || t.project === proj));
  const openIds = new Set(open.map(t => String(t.id)));
  const short = (t) => ({ id: t.id, project: t.project, importance: t.importance, text: (t.text || '').slice(0, 80) });

  /* A task the OWNER alone may move is not ready work. It says so (owner_kind "human"), or it is
   * assigned to a role this instance declared a human owner (HUB/owner-roles.json). An agent that
   * reads "ready" as "I can start this" is then promised work nobody but the owner may touch —
   * the same promise the agenda already refuses to make: there those tasks are owner buttons.
   *
   * Such a task leaves the graph, and the edges that pointed at it leave with it: a task behind
   * it waits on nothing that is in the graph, so it is unblocked — and it is certainly not a
   * cycle. Counting a dependency that is not there as a cycle is how four healthy tasks on the
   * live hub came to be marked "cyclic" while their own dependency graph was a plain DAG. */
  const owners = new Set(ownerRoles());
  const isOwnerOnly = isOwnerTask(owners);
  const ownerOnly = open.filter(isOwnerOnly);
  const ownerOnlyIds = new Set(ownerOnly.map(t => String(t.id)));
  // deps that are THEMSELVES still open (i.e. actually blocking); a done/absent dep is satisfied.
  const openDeps = (t) => (Array.isArray(t.depends_on) ? t.depends_on.map(String) : [])
    .filter(d => openIds.has(d) && !ownerOnlyIds.has(d));

  // A task under the owner's hold is NOT ready: a formal ready count otherwise
  // reads as available work while the tasks are frozen by the owner's decision.
  // Same tag set the head sensor uses on the fleet side.
  const HOLD_TAGS = new Set(["hold", "parked", "owner-hold", "owner-blocked", "owner-held"]);
  const isHeld = (t) => (Array.isArray(t.tags) ? t.tags : []).some(x => HOLD_TAGS.has(String(x).toLowerCase()));
  // Nor is one whose cross-project review is still out: it waits like a frozen root, and is
  // listed apart (awaitingReview) so the count of ready work is not padded with it.
  const reviewIds = new Set(open.filter(t => !isHeld(t) && isReviewHeld(t)).map(t => String(t.id)));
  const awaitingReview = open.filter(t => reviewIds.has(String(t.id)));
  const heldIds = new Set([...open.filter(isHeld).map(t => String(t.id)), ...reviewIds]);
  const held = open.filter(isHeld);
  const graphable = open.filter(t => !isHeld(t) && !reviewIds.has(String(t.id)) && !isOwnerOnly(t));
  const ready = graphable.filter(t => openDeps(t).length === 0);
  const blocked = graphable.filter(t => openDeps(t).length > 0)
    .map(t => ({ ...short(t), waitingOn: openDeps(t) }));

  // Kahn layers: layer 0 = ready now; layer k unlocks once all lower layers done.
  const layers = []; const placed = new Set(heldIds);  // held = frozen root
  let frontier = graphable.filter(t => openDeps(t).every(d => placed.has(d))).map(t => String(t.id));
  while (frontier.length) {
    layers.push(frontier); frontier.forEach(id => placed.add(id));
    frontier = graphable.filter(t => !placed.has(String(t.id)) && openDeps(t).every(d => placed.has(d)))
      .map(t => String(t.id));
  }
  const cyclic = graphable.filter(t => !placed.has(String(t.id))
    && !openDeps(t).some(d => heldIds.has(d))).map(t => String(t.id)); // unplaceable = in/behind a cycle

  // WEIGHT = MEASURED TIME, not a task count. Every closed task carries created and
  // done, so honest durations are already derivable; the estimate for an open task is
  // the median measured duration of its project's closed tasks. Fallback is 1 unit,
  // i.e. the old task-count behaviour, and `weighting` below says which was used.
  const _mins = (a, b) => {
    const x = Date.parse(String(a || '').replace(' ', 'T') + 'Z');
    const y = Date.parse(String(b || '').replace(' ', 'T') + 'Z');
    return (Number.isFinite(x) && Number.isFinite(y) && y > x) ? (y - x) / 60000 : null;
  };
  const _closed = new Map();
  for (const t of all) {
    if (t.status !== 'done') continue;
    const m = _mins(t.created, t.done);
    if (m == null) continue;
    if (m > 10080) continue;   // > 7 days = sat in the backlog, not work time
    if (!_closed.has(t.project)) _closed.set(t.project, []);
    _closed.get(t.project).push(m);
  }
  const _median = (xs) => {
    if (!xs || !xs.length) return null;
    const v = [...xs].sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  const _weight = (t) => {
    const own = _mins(t.created, t.done);
    if (own != null) return Math.max(1, own);
    const med = _median(_closed.get(t.project));
    return med != null ? Math.max(1, med) : 1;
  };
  const _timed = [..._closed.entries()].filter(([, v]) => v.length >= 3).length;

  // Longest dependency chain (critical path) over the acyclic part — DP in layer order, no recursion.
  const depth = new Map(), parent = new Map();
  for (const layer of layers) for (const id of layer) {
    let best = 0, bp = null;
    for (const d of openDeps(byId.get(id))) if ((depth.get(d) || 0) >= best) { best = depth.get(d) || 0; bp = d; }
    depth.set(id, best + _weight(byId.get(id) || {})); parent.set(id, bp);
  }
  let end = null, max = 0;
  for (const [id, d] of depth) if (d > max) { max = d; end = id; }
  const criticalPath = [];
  for (let x = end; x != null; x = parent.get(x)) criticalPath.unshift(x);
  // the way to the goal: its longest open chain, and which of its parts can start now
  let goal = null;
  const gid = proj ? projectGoal(proj) : null;
  if (gid) {
    const closure = goalClosure(all, gid);
    const pathTo = [];
    if (depth.has(String(gid))) for (let x = String(gid); x != null; x = parent.get(x)) pathTo.unshift(x);
    goal = { id: gid, open: closure.size, done: byId.get(String(gid))?.status === 'done',
      ready: ready.filter(t => closure.has(String(t.id))).map(t => t.id), path: pathTo };
  }

  return {
    project: proj,
    counts: { open: open.length, ready: ready.length, held: held.length, awaitingReview: awaitingReview.length, blocked: blocked.length,
              ownerOnly: ownerOnly.length, cyclic: cyclic.length, depth: layers.length,
              criticalMinutes: Math.round(max) },
    ready: ready.map(short),
    held: held.map(short),
    awaitingReview: awaitingReview.map(short),
    ownerOnly: ownerOnly.map(short),
    blocked,
    layers,
    criticalPath,
    goal,
    cycles: cyclic,
    weighting: _timed
      ? `measured minutes: median of tasks closed within 7 days in ${_timed} project(s); fallback 1 unit`
      : 'task-count (no project has 3+ closed tasks with timestamps yet)',
    generated: now(),
  };
}
/** Is `path` inside somebody's live claim? Pure read; exit-code semantics live in the CLI. */
export function runClaimCheck(a = {}) {
  const p = String(a.path || '').trim();
  if (!p) throw new Error('path required: the file you are about to edit');
  let project = a.project ? slugify(a.project) : null, root = a.root || null;
  if (!project && a.local === false) throw new Error('project required on a remote server: it cannot resolve a path on your machine');
  if ((!project || !root) && a.local !== false) {
    const ctx = resolveContext(path.isAbsolute(p) ? (fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p)) : process.cwd());
    project = project || ctx.project; root = root || ctx.root;
  }
  if (!project) return { path: p, project: null, free: true, holders: [], mine: [], unmatchable: [], hint: 'no project resolves for this path — pass project, or write a .hubd marker at the repo root' };
  const rel = relTo(root, p);
  const holders = [], mine = [], unmatchable = [];
  for (const c of activeClaims(loadClaims().claims).filter(c => slugify(c.project) === project)) {
    const pats = areaPatterns(c.area);
    const row = { agent: c.agent, area: c.area, since: c.since, ttlMin: c.ttlMin ?? 240, ...(c.note ? { note: c.note } : {}) };
    if (!pats) { unmatchable.push(row); continue; }
    if (pats.some(re => re.test(rel))) (a.agent && c.agent === a.agent ? mine : holders).push(row);
  }
  return { path: p, rel, project, root, free: holders.length === 0, holders, mine, unmatchable };
}

export function runClaim(a) {
  let taskId = null;
  if (a.task != null && a.task !== '') {
    taskId = a.task;
    const t = runTaskGet({ id: a.task }).task;
    if (t.status !== 'open') throw new Error(`task #${t.id} is ${t.status} — there is nothing to start`);
    const hold = reviewHoldError(t, 'started');
    if (hold) throw hold;
    a = { ...a, project: a.project || t.project, area: taskClaimArea(t.id) };
  }
  // Name the fields actually missing: this error fired on 4 of 33 real hub_claim
  // calls, the worst rate of any tool, and listing all three told the caller
  // nothing about which one it had left out.
  const missing = ['project', 'area', 'agent'].filter(k => !a[k]);
  if (missing.length) throw new Error('missing required: ' + missing.join(', ') + ' (claim needs project, area, agent)');
  requireAuthor(a.agent, 'agent');   // a claim holder is an author: "claude" holds nothing anyone can tell apart
  const out = withLock(CLAIMS, () => {
    const db = loadClaims();
    db.claims = activeClaims(db.claims);
    const others = db.claims.filter(c => c.project === a.project && c.agent !== a.agent);
    const existing = others.find(c => c.area === a.area);
    const overlapping = existing ? [] : others.filter(c => areasOverlap(c.area, a.area));
    // `?? 240` as activeClaims reads it: a claim written without ttlMin made this NaN, and
    // toISOString() on an Invalid Date throws — the new claim was saved and the call still failed.
    const until = (c) => new Date(parseTs(c.since).getTime() + (c.ttlMin ?? 240) * 60000)
      .toISOString().slice(0, 16).replace('T', ' ');
    // exclusive: a live claim by another agent on the same area refuses this one, and nothing is
    // written. Checked under the lock, so of two agents racing for one task exactly one holds it.
    // A task's area names the task, whatever project the claim was filed under.
    if (a.exclusive) {
      const holder = db.claims.find(c => c.area === a.area && c.agent !== a.agent && (taskId != null || c.project === a.project));
      if (holder) return { ok: false, refused: true, holder: { agent: holder.agent, area: holder.area, until: until(holder) },
        error: `${a.area} is held by ${holder.agent} until ${until(holder)}; nothing was claimed` };
    }
    const ttlMin = a.ttlMin ?? 240;
    const claim = { id: crypto.randomUUID(), project: a.project, area: a.area, agent: a.agent, since: now(), ttlMin };
    if (a.note) claim.note = a.note;
    db.claims.push(claim);
    atomicWrite(CLAIMS, db);
    const matchable = areaPatterns(a.area) !== null;
    const result = { ok: true, claim, matchable,
      ...(matchable ? {} : { hint: 'this area is prose, so `hub claim check <path>` cannot match files against it — a glob like "src/**/*.ts" or "docs/{a,b}.md" would' }) };
    if (existing) result.warning = `area already claimed by ${existing.agent} until ${until(existing)}`;
    else if (overlapping.length) {
      result.overlaps = overlapping.map(c => ({ agent: c.agent, area: c.area, until: until(c) }));
      result.warning = 'area overlaps ' + result.overlaps.map(o => `${o.area}, claimed by ${o.agent} until ${o.until}`).join('; ');
    }
    return result;
  });
  if (taskId != null && out.ok) {
    try {
      const db = loadTasks();
      const t = db.tasks.find(x => String(x.id) === String(taskId));
      if (t) out.dossier = taskDossier(t, db);
    } catch {}
  }
  return out;
}

export function runRelease(a) {
  if (a.task != null && a.task !== '' && !a.id) {
    const t = runTaskGet({ id: a.task }).task;
    a = { ...a, project: t.project, area: taskClaimArea(t.id) };
  }
  return withLock(CLAIMS, () => {
    const db = loadClaims();
    const before = db.claims.length;
    if (a.id) {
      db.claims = db.claims.filter(c => c.id !== a.id);
    } else {
      db.claims = db.claims.filter(c => !(c.project === a.project && c.area === a.area && c.agent === a.agent));
    }
    atomicWrite(CLAIMS, db);
    return { ok: true, removed: before - db.claims.length };
  });
}

/** A head's verdict on a branch, as written into the journal: "ACCEPT <sha> <branch> ..." or the
 *  same with a leading "decision:". Null for anything else. */
export function parseVerdict(text) {
  const m = /^\s*(?:decision:\s*)?(ACCEPT|REJECT)\s+([0-9a-f]{7,40})\b(?:\s+([^\s:]+))?/.exec(String(text || ''));
  if (!m) return null;
  const branch = m[3] && !/^[→>-]+$/.test(m[3]) ? m[3] : null;
  return { verdict: m[1].toLowerCase(), sha: m[2], branch };
}

/** A task's title: its first non-empty line, at most `max` characters, cut at a word where one is
 *  near. Old tasks carry a whole brief in `text`; nothing is rewritten, the rest stays one click
 *  away as `text`. */
export function taskTitle(text, max = 80) {
  const first = String(text || '').split('\n').map(l => l.trim()).find(Boolean) || '';
  if (first.length <= max) return first;
  const cut = first.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return (sp >= max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:(—-]+$/, '') + '…';
}

// project: the board of one project, its tasks and its journal only (a view of one project read
// the whole board, over a megabyte on a live hub, and its "recent" from every project's 30 lines)
export function runKanban({ doneWindowHours = 24, project = null } = {}) {
  const db = loadTasks();
  const inProject = (x) => !project || x.project === project;
  const nowMs = Date.now();
  const todayPlus3 = new Date(nowMs + 3 * 86400000).toISOString().slice(0, 10);
  const todayStr = new Date(nowMs).toISOString().slice(0, 10);
  const cutoff = nowMs - doneWindowHours * 3600000;
  const openIds = new Set(db.tasks.filter(t => t.status === 'open').map(t => t.id));
  // depends_on may carry numeric engine ids OR legacy gid strings ("T-002").
  // Resolve both to the numeric id so "blocked" actually fires either way.
  const gidToId = new Map(db.tasks.filter(t => t.gid).map(t => [t.gid, t.id]));
  const depId = (dep) => {
    const n = Number(dep);
    return Number.isInteger(n) && String(n) === String(dep) ? n : (gidToId.get(dep) ?? dep);
  };

  function isBlocked(t) {
    if (!t.depends_on || !t.depends_on.length) return false;
    return t.depends_on.some(dep => openIds.has(depId(dep)));
  }

  function mapTask(t) {
    return {
      id: t.id, project: t.project, title: taskTitle(t.text), text: t.text,
      importance: t.importance, deadline: t.deadline || null,
      assignee: t.assignee || null, depends_on: t.depends_on || [],
      resources: t.resources || [],
      blocked: isBlocked(t), overdue: !!(t.deadline && t.deadline < todayStr),
      // waiting for the projects it touches to rule (cross-project review): not work to take yet
      ...(isReviewHeld(t) ? { awaitingReview: reviewState(t).waiting } : {}),
    };
  }

  const sortOpen = (list) => [...list].sort(byUrgency(todayPlus3));

  const queued = sortOpen(db.tasks.filter(t => inProject(t) && t.status === 'open' && !t.assignee)).map(mapTask);
  const inProgress = sortOpen(db.tasks.filter(t => inProject(t) && t.status === 'open' && t.assignee)).map(mapTask);
  const doneToday = db.tasks
    .filter(t => inProject(t) && t.status === 'done' && t.done && parseTs(t.done).getTime() >= cutoff)
    .sort((a, b) => b.done > a.done ? 1 : -1)
    .map(mapTask);

  // newest first; of one minute, the later line first. A delivery is mail, a row of its own (mail.mjs).
  const journal = [...journalEntries()].filter(inProject).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)).reverse();
  const inbox = journal.filter(e => e.kind !== DELIVERY)
    .slice(0, 30)
    .map(e => ({ ts: e.ts, project: e.project, agent: e.agent, kind: e.kind, text: e.text }));
  const mail = deliveries(journal).slice(0, MAIL_LIMIT);

  return { queued, inProgress, doneToday, inbox, mail, generated: now() };
}

