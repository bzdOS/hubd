import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { LEVELS, entryReflect, isExampleRule, isNoRule, promoteCandidates, reflectDigest, ruleId, ruleKey, sameRule } from './reflect.mjs';
import { deliveries, DELIVERY, MAIL_LIMIT } from './mail.mjs';
import { signTaskEvent, privilegedTaskEvent } from './keys.mjs';
import { checkHold, holdsSummary, applyResults, renderHolds, HOLD_LIMITS } from './holds.mjs';
import { isDefectTask, defectFields, isDefectBypass, looksLikeDefect, DEFECT_FIELDS_396 } from './defect.mjs';
import { CLAIMS, HUB, JOURNAL_NODE, PROJ, RESOURCES, TASK_EVENTS, VERSION, ensureHubDirs, now, parseTs, slugify } from './base/env.mjs';
import { assertProse, requireAuthor } from './base/guard.mjs';
import { appendHistory, atomicWrite, digestOf, readJson, withLock } from './base/fs.mjs';
import { gitBranch, gitDiffSummary, gitFacts, projectMetrics, sh } from './base/git.mjs';
import {
  RESERVED_CARDS, buildGraph, canonProject, cardFrontmatter, cardHandoffs, cardPath, cardPreservedSections, cardRecordedPath, cardScaffold,
  cardSections, extractLinks, findProjectDuplicates, frontToText, handoffAgent, hasHeading, headingFor, isPlaceholder, liveHeading, markerFiles,
  modeClass, modeOf, namespaceHint, parseFront, patchDigest, projectCards, projectSlugSet, readCard, readResource, resourcePath, sectionBody,
  sectionHeadings, sectionsConfig,
} from './core/cards-read.mjs';
import {
  ROLE_GONE, goalClosure, goalsOf, lawFor, lawRuler, lawsLimit, ownerRoles, projectGoal, projectLaws, roleOffState, roleRegistry, rulesConfig,
} from './core/rules-read.mjs';
import {
  activeClaims, areaPatterns, areasOverlap, claimsTouched, loadClaims, recentFiles, relTo, resolveContext, taskClaimArea, underRoot,
} from './core/claims-store.mjs';
import { ackEnvNotices, ensureLocalIgnores, envChecks, envObservations, shippedProtocol } from './core/env-checks.mjs';
import {
  appendTaskEvent, cardStamp, collapseRepeats, daysSince, digestLag, journalEntries, journalSince, journalSinceMs, journalTail, lastDecisionByProject,
  lastJournalByProject, reflectEntries, sinceToMs,
} from './core/journal-read.mjs';
import { cardLogAppend, cardTrace, journalAppend } from './core/journal-write.mjs';
import { loadPresence, presenceAlive, presenceSnapshots, runPresence } from './core/presence-presence.mjs';
import { loadTasks, readTaskEvents, rebuildTaskCache, stampAfter } from './core/tasks-store.mjs';
import { TRIVIAL_ACCEPT, acceptBashOnly, acceptBashOnlyWhy, acceptMuteTail, acceptMuteWhy } from './core/tasks-fields.mjs';
import { adjacencyContext, cutTo, isReviewHeld, reviewHoldError, reviewRulers, reviewState, taskAdjacency } from './core/tasks-review-state.mjs';
import { taskDossier } from './core/tasks-dossier.mjs';
import { runTaskAdd, runTaskGet, runTaskList } from './core/tasks-commands.mjs';
import { runTaskUpdate } from './core/tasks-update.mjs';
import { HOLD_TAGS, byUrgency, claimedTaskIds, eligibleOpen, isOwnerTask, nobodysWork, ownerWaiting } from './core/views-next.mjs';
import { resolveTaskRef, runReport } from './core/report-report.mjs';
import { assertDigestSize, cardBaseFor, cardLimits, editSection, rotateCardOverflow } from './core/cards-edit.mjs';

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

/* `hub card show`: a card read back, whole or one section. Writing a card had a command and reading
 * one had none, so a fleet cut a role's "## Handoff <role>" out of the file with awk. `section`
 * is a heading, matched as every writer matches one (case and trailing blanks aside), or a section
 * key from sections.json, which finds the heading this card holds it under.
 * A section the card does not hold has body null. */
export function runCardShow(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub card show <slug>');
  const project = canonProject(a.project);
  const file = cardPath(project);
  const text = readCard(project);
  if (text == null) throw new Error(`no card for ${a.project}: ${file} does not exist`);
  const { preamble, sections } = cardSections(text);
  if (a.section == null) return { project, file, text, preamble, sections };
  const want = String(a.section).trim();
  const isKey = sectionsConfig().some(s => s.key === want);
  const heading = hasHeading(text, want) || !isKey ? want : liveHeading(text, want);
  const same = sections.filter(x => x.heading.toLowerCase() === heading.toLowerCase());
  return { project, file, section: want, heading: same.length ? same[0].heading : heading,
    body: same.length ? same[0].body : null, repeated: same.length };
}

/**
 * Every rule that CAN be checked, checked. Read-only, never throws, never files anything.
 * A lint appears in `findings` whether or not it is enforced; `enforced` says which ones the
 * instance opted into, so "we have a rule about that" and "the rule bites" stay distinguishable.
 */
/** The patterns of a `private` value (a regex string or a list of them) that compile, as the
 *  sensor compiles them: an invalid one is dropped there, so it must not count as declared here. */
export function validPatterns(p) {
  return (Array.isArray(p) ? p : [p]).filter(x => {
    if (typeof x !== 'string' || !x) return false;
    try { new RegExp(x, 'i'); return true; } catch { return false; }
  });
}
/** Whether the hub-wide private patterns (sense.json -> private) hold at least one that compiles. */
export function privatePatternsDeclared() {
  try { return validPatterns((JSON.parse(fs.readFileSync(path.join(HUB, 'sense.json'), 'utf8')) || {}).private).length > 0; }
  catch { return false; }
}

/* Two readers of one work queue, seen two ways.
 *   cursor  two live waiters on ONE cursor on this node. queueWait records it the moment the second
 *           one starts and clears it once one is left, so it is true now: each message goes to one
 *           of them at random, and each thinks it saw the whole queue.
 *   nodes   one role alive on two nodes at once. Every node keeps its own cursors, so there BOTH
 *           receive every message and both act on it — an orphaned session on a second node once
 *           undid a worker's tree for ten hours this way.
 * Broadcast roles (subscriber-roles.json) and owner roles have many readers by design. With a role
 * registry, only declared roles count: a free-form presence `role` is not necessarily a queue. */
export function queueReaderConflicts() {
  const out = [];
  for (const role of ((envObservations()['cursor-conflict'] || {}).values || [])) out.push({ role: String(role), how: 'cursor', nodes: [JOURNAL_NODE] });
  const skip = new Set(ownerRoles());
  for (const dir of new Set([HUB, process.env.HUBD_TEAM_DIR].filter(Boolean))) {
    try { for (const r of JSON.parse(fs.readFileSync(path.join(dir, 'subscriber-roles.json'), 'utf8'))) skip.add(r); } catch {}
  }
  const roster = roleRegistry();
  const nowMs = Date.now();
  const byRole = new Map();
  const add = (p, node) => {
    if (!p || !p.agent || !node || !presenceAlive(p, nowMs)) return;
    const role = p.role || p.agent;
    if (skip.has(role) || (roster.size && !roster.has(slugify(role)))) return;
    (byRole.get(role) || byRole.set(role, new Set()).get(role)).add(node);
  };
  for (const p of loadPresence()) add(p, p.node || JOURNAL_NODE);
  for (const sn of presenceSnapshots()) for (const p of sn.agents) add(p, sn.node);
  for (const [role, nodes] of byRole) {
    if (nodes.size > 1 && !out.some(o => o.role === role)) out.push({ role, how: 'nodes', nodes: [...nodes].sort() });
  }
  return out;
}
function readerConflictText(c) {
  return c.how === 'cursor'
    ? { what: `two live sessions wait on the work queue "${c.role}" through one cursor — each message reaches only one of them, and neither knows`,
        fix: `stop one of them, or give each its own cursor: declare "${c.role}" in subscriber-roles.json (a broadcast) and start each with its own HUBD_SUBSCRIBER` }
    : { what: `the role "${c.role}" is alive on ${c.nodes.length} nodes at once (${c.nodes.join(', ')}) — each node has its own cursor, so every order to it is carried out ${c.nodes.length} times`,
        fix: `stop the session that should not be running (hub presence --role ${c.role} shows both), or declare "${c.role}" a broadcast in subscriber-roles.json if it is meant to have many readers` };
}

export function runLint(a = {}) {
  const { strict, money } = rulesConfig();
  const findings = [];
  const notes = [];
  const gatesHeading = headingFor('gates');
  const restrict = Array.isArray(a.projects) ? a.projects.map(slugify) : null;

  // A declared law that the engine can only check approximately says so here, once, rather than
  // letting a finding imply a precision it does not have (task maple-80).
  if (rulesConfig().laws['report-at-end-only']) {
    notes.push('report-at-end-only is declared: hub audit checks it per calendar day from journal, task creation, claim and presence timestamps — heartbeats keep no history, so a session is approximated by the day.');
  }

  // (1) A gate with no date cannot expire, so it is not a gate — it is an intention. Only money
  //     bets are held to it (see rulesConfig), and silence here is reported, not implied.
  if (!money.length) {
    notes.push('gate-without-date checked nothing: no money bets are declared. List them in rules.json → money ["<slug>", ...] — the gate rule only covers those.');
  }
  for (const c of projectCards()) {
    if (restrict && !restrict.includes(c.slug)) continue;
    if (!money.includes(c.slug)) continue;
    const body = sectionBody(c.text, liveHeading(c.text, 'gates'));
    if (isPlaceholder(body)) continue;
    if (!/\d{4}-\d{2}-\d{2}/.test(body)) {
      findings.push({ id: 'gate-without-date', severity: 'med', project: c.slug,
        what: `${c.slug} is a declared money bet and its ${gatesHeading} section names a criterion but no date — nothing can ever declare it missed`,
        fix: `add the date to ## ${gatesHeading} (hub section add ${c.slug} gates "<criterion> by YYYY-MM-DD" --by <you>)` });
    }
  }

  // (2) A decision only a human can make, filed as one undivided task, is a task nobody can
  //     start: the agent part and the 30-second human part have to be separable to move.
  for (const t of loadTasks().tasks.filter(t => t.status === 'open')) {
    if (restrict && !restrict.includes(t.project)) continue;
    const human = t.owner_kind === 'human';
    const comms = (t.cat || t.kind) === 'communicative';
    if (human && comms && !(Array.isArray(t.depends_on) && t.depends_on.length)) {
      findings.push({ id: 'button-without-prep', severity: 'med', project: t.project, task: t.id,
        what: `#${t.id} [${t.project}] is a human-owned communicative task with no prep it depends on — the owner has to both prepare and decide`,
        fix: 'split it: an agent task that prepares the package, and this one depending on it (hub_task_update depends_on)' });
    }
  }

  /* A task that reads like a bug report and carries no defect tag: the class guard does not hold it
   * (task 396). A guess at its words, so a candidate, with how to say it is none. */
  {
    const cands = loadTasks().tasks.filter(t => t.status === 'open' && (!restrict || restrict.includes(t.project)) && looksLikeDefect(t));
    for (const t of cands) findings.push({ id: 'defect-untagged', severity: 'low', project: t.project, task: t.id,
      what: `#${t.id} [${t.project}] reads like a defect and has no defect tag: ${String(t.text || '').split('\n')[0].slice(0, 100)}`,
      fix: `tag it defect if it is one (hub_task_update tags), so it closes only with its class fixed; tag it not-defect if it is not` });
  }

  /* (3) A card the engine cannot check.
   *
   * The freshness checks — hub_status's digestStale, hub_brief's staleDigests, the audit's
   * card-behind-journal — all key off the card's own `- synced:`/`- set:` line, and every one of
   * them SKIPS a card that has none. On the hub this was written against, three of thirty-nine
   * cards had no digest line, and two of those were substantial: 55 and 60 lines, nine sections,
   * real content that no freshness check has ever looked at. The card reads perfectly well to a
   * person and is invisible to the instrument, which is the worst of the two states to be in,
   * because nothing ever says so.
   *
   * (4) And the degenerate case, kept separate because the remedy is different: a card that is a
   * title and nothing else (one card was one line, no sections). "Write the card" and "stamp the
   * card you already wrote" are not the same job. */
  for (const c of projectCards()) {
    if (restrict && !restrict.includes(c.slug)) continue;
    const lines = String(c.text || '').split('\n').filter(l => l.trim());
    const sections = (String(c.text || '').match(/^## /gm) || []).length;
    if (lines.length <= 2 && !sections) {
      findings.push({ id: 'card-empty', severity: 'med', project: c.slug,
        what: `${c.slug}.md is ${lines.length} line(s) with no sections — the card exists and says nothing`,
        fix: `hub card ${c.slug} -m "<what this project is and where it stands>" --by <you>` });
      continue;   // no point telling an empty card it also lacks a digest
    }
    if (!/^- (?:synced|set): /m.test(c.text)) {
      findings.push({ id: 'card-without-digest', severity: 'med', project: c.slug,
        what: `${c.slug}.md has ${lines.length} lines and ${sections} section(s) but no digest line, so every freshness check skips it silently`,
        fix: `hub card ${c.slug} -m "<what is true now>" --by <you>  (writes the "- synced:" line the checks read)` });
    }
    // The Laws section is never rotated, and hub_context hands it to every role of the project at
    // the start of every session: one card reached 116 laws, 17 KB.
    const laws = projectLaws(c.slug);
    const lawBytes = Buffer.byteLength(laws.map(l => l.line).join('\n'), 'utf8');
    const limit = lawsLimit(c.slug);
    if (lawBytes > limit.bytes) {
      findings.push({ id: 'laws-too-long', severity: 'med', project: c.slug,
        what: `${c.slug} has ${laws.length} laws, ${(lawBytes / 1024).toFixed(1)} KB, over ${+(limit.bytes / 1024).toFixed(1)} KB (${limit.source}): every role reads them at the start of every session`,
        fix: `hub reflect --laws --project ${c.slug} --json lists them with ids; retire what no longer holds: hub reflect --retire <id> --reason "<why>" --project ${c.slug} --by <head>` });
    }
    // The whole card over its cap (task 410). A write brings a card under it; one still over it
    // has not been written since, or is over by what is never moved (its laws, its digest).
    const cardCap = cardLimits().cardBytes, cardBytes = Buffer.byteLength(c.text, 'utf8');
    if (cardCap && cardBytes > cardCap) {
      findings.push({ id: 'card-too-big', severity: 'med', project: c.slug,
        what: `${c.slug}.md is ${(cardBytes / 1024).toFixed(1)} KB, over the card cap of ${+(cardCap / 1024).toFixed(1)} KB: every session of its roles reads it whole`,
        fix: `hub cards compact --apply --by <you> moves the oldest entries to projects/history/${c.slug}/; if laws keep it over, retire laws (laws-too-long)` });
    }
  }

  // (5) Duplicate project cards: two slugs for the same repo or working directory.
  //     A duplicate has already sent a worker into an empty loop.
  const dupes = findProjectDuplicates();
  for (const [a, b] of dupes) {
    findings.push({ id: 'duplicate-project', severity: 'high', project: a,
      what: `${a}.md and ${b}.md likely describe the same project (same path or repo) — a worker was observed entering an empty loop on a duplicate`,
      fix: `hub cards merge ${b} ${a} --by <you>  (aliases ${b} → ${a} and archives ${b}.md)` });
  }

  /* (6) Work assigned to a name no role answers to. A task on a retired or misspelt role is open
   *     forever and nobody's: no loop waits under that name, no supervisor counts it as anyone's
   *     idle time. Owner roles and human-owned tasks are people, not roles, and are left alone.
   *     Checked only once a registry exists — before that every assignee would be "unknown". */
  const roster = roleRegistry();
  if (!roster.size) {
    notes.push('assignee-outside-roster checked nothing: no roles are declared (resource cards of type "role").');
  } else {
    const owners = new Set(ownerRoles().map(slugify));
    const orphans = new Map();
    for (const t of loadTasks().tasks.filter(t => t.status === 'open' && t.assignee)) {
      if (restrict && !restrict.includes(t.project)) continue;
      const who = slugify(t.assignee);
      if (owners.has(who) || t.owner_kind === 'human') continue;
      // A role switched off is on the roster and runs nothing: a head handed its project over, and
      // the release task assigned to it stayed open under its name, read by no loop.
      if (roster.has(who) && roster.get(who).status !== 'off') continue;
      (orphans.get(t.assignee) || orphans.set(t.assignee, []).get(t.assignee)).push(t.id);
    }
    for (const [who, ids] of [...orphans].sort((x, y) => y[1].length - x[1].length)) {
      const off = roster.has(slugify(who));
      findings.push({ id: 'assignee-outside-roster', severity: 'low', tasks: ids,
        what: `${ids.length} open task(s) assigned to "${who}", which ${off ? 'is a role switched off (status: off)' : 'is neither a declared role nor an owner role'}: #${ids.slice(0, 8).join(', #')}${ids.length > 8 ? ' …' : ''}`,
        fix: off
          ? `reassign them to a live role: hub task update <id> --assignee <role> --by <you>`
          : `reassign them (hub task update <id> --assignee <role> --by <you>), or declare the role: hub resource set ${slugify(who)} --type role --attr rank=worker --attr project=<slug> --by <you>` });
    }
  }

  // (7) Two live readers on one work queue — see queueReaderConflicts.
  for (const c of queueReaderConflicts()) findings.push({ id: 'two-readers-one-queue', severity: 'high', role: c.role, ...readerConflictText(c) });

  /* (8) A head that accepts branches for a repo with no private patterns to check them against.
   *     The sensor fails every such branch (a check with nothing to check with is not a pass), so
   *     this is the finding that says why before a head meets it branch by branch. */
  if (roster.size) {
    const global = privatePatternsDeclared();
    for (const h of [...roster.values()].filter(r => r.rank === 'head' && r.status !== 'off' && r.attrs && r.attrs.repo)) {
      if (global || validPatterns(h.attrs.private).length) continue;
      if (restrict && !(h.project && restrict.includes(h.project))) continue;
      findings.push({ id: 'private-check-undeclared', severity: 'high', role: h.role, project: h.project || undefined,
        what: `head ${h.role} accepts branches of ${h.attrs.repo}, and no private pattern that compiles is declared (an invalid regex is dropped) — the sensor fails every branch until one is`,
        fix: `declare them as data: "private": ["<regex>", ...] in the hub's sense.json (every head), or hub resource set ${h.role} --attr private='<regex>' --by <you> (this head)` });
    }
  }

  /* (9) A task held for cross-project review, one of whose projects has no live head: nobody can
   *     rule for it, so it is held for good — only an owner role can release it. And a task filed
   *     before the graph said two projects were tied, which the hub has never read again. */
  if (roster.size) {
    const ctx = adjacencyContext();
    for (const t of loadTasks().tasks.filter(x => x.status === 'open')) {
      if (restrict && !restrict.includes(t.project)) continue;
      const st = reviewState(t);
      if (st && st.held) {
        const headless = st.waiting.filter(p => !reviewRulers(p, roster).heads.length);
        if (headless.length) findings.push({ id: 'review-no-head', severity: 'high', project: t.project, task: t.id,
          what: `#${t.id} [${t.project}] is held for cross-project review and ${headless.join(', ')} has no live head to rule on it — nobody but an owner role can release it`,
          fix: `give ${headless[0]} a live head (hub resource set <role> --type role --attr rank=head --attr project=${headless[0]} --by <you>), or an owner role rules: hub task review ${t.id} agree|object "<text>" --project ${headless[0]} --by <owner role>` });
      }
      if (st && st.exempt) continue;
      const adj = taskAdjacency({ project: t.project, text: t.text, resources: t.resources }, ctx);
      const known = new Set(st ? st.need : []);
      const fresh = adj.need.filter(p => !known.has(p));
      if (fresh.length) findings.push({ id: 'review-unrecorded', severity: 'med', project: t.project, task: t.id,
        what: `#${t.id} [${t.project}] now reads as touching ${fresh.join(', ')} (${fresh.map(p => (adj.touches[p] || []).join('; ')).join('; ')}), but its review was never taken: the task was filed before that tie existed`,
        fix: `hub task update ${t.id} ${(t.resources || []).length ? '--resource ' + t.resources.join(',') : '--text "<its text, as it is>"'} --by <you> reads it again (and holds it until the projects have ruled)` });
    }
  }

  const LINT_DEFAULTS = {
    'review-no-head': 'A task held for another project\'s review is released by that project\'s head; with no live head it is held for good.',
    'review-unrecorded': 'The hub reads adjacency when a task is filed or edited; a tie drawn later holds nothing until the task is read again.',
    'gate-without-date': 'A gate is a date plus a criterion; without a date it is an intention.',
    'two-readers-one-queue': 'A work queue has one reader per cursor; a second one silently takes half the orders.',
    'button-without-prep': 'Work only the owner can do splits into prep (an agent) and the button (the owner).',
    'card-empty': 'A card is what a session reads before it acts; a title is not a card.',
    'card-without-digest': 'A card no check can read is unchecked, however well it reads to a person.',
    'laws-too-long': 'A law every role reads at the start of every session costs every session; one that no longer holds is retired.',
    'card-too-big': 'A card is read whole at the start of every session; its history is what the session does not read.',
    'duplicate-project': 'Two slugs for the same project split its history and tasks between two cards — a worker was seen entering an empty loop.',
    'assignee-outside-roster': 'The role registry is the only source of role names; work assigned to any other name is nobody\'s.',
    'private-check-undeclared': 'What counts as private is data the owner declares; a check that has none passes nothing.',
    'defect-untagged': 'A bug is fixed by fixing its class; a defect the tag does not name is one the guard cannot hold to it.',
  };
  for (const f of findings) {
    const law = lawFor(f.id, LINT_DEFAULTS[f.id] || f.id);
    f.law = law.text; f.lawSince = law.since; f.lawDeclared = law.declared;
    f.enforced = !!strict[f.id];
  }
  const enforcedIds = Object.keys(strict).filter(k => strict[k]);
  return { findings, notes, enforced: enforcedIds, generated: now() };
}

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

/* ── The audit rides on traffic it does not generate ──
 *
 * roles/auditor.md has existed for months and has never been run once. hub_lint and hub_audit both
 * work; nothing calls them, because calling them is a separate decision somebody has to remember to
 * make, and the whole class of thing they catch is the class nobody remembers. A check that depends
 * on being remembered checks nothing.
 *
 * So the findings ride on the two calls a session already makes — hub_brief at the start, and
 * hub_whatsnew on return. Top few only, each quoting the rule it enforces with the date that rule
 * was written, exactly as the filed incidents do: an engine's opinion carries no weight, the
 * reader's own past decision does.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO — and the spec asked for it — is file anything. The proposal
 * was that a finding older than seven days should be applied automatically under the author
 * `auditor-ambient`, one incident per key. That is an agent writing a record that claims a
 * verdict nobody reached, which is the same move as "acknowledged in version X" that this project
 * bans in so many words. A finding that has sat for a week is not thereby decided; it is a finding
 * that has sat for a week, and saying so is the whole of what an instrument may do here.
 * `hub audit --apply` still files, from a human's or an agent's explicit call, with their name on
 * it. That is the difference between a report and a forgery.
 *
 * Read-only. Never throws: it is a passenger on someone else's call, and a passenger that can
 * crash the vehicle is not worth carrying. */
export function runReview(a = {}) {
  const limit = Number.isFinite(a.limit) ? Math.max(0, a.limit) : 3;
  const rank = { high: 0, med: 1, low: 2 };
  let all = [], lintTotal = 0, auditTotal = 0, notes = [];
  try {
    const l = runLint({});
    lintTotal = l.findings.length;
    all = all.concat(l.findings.map(f => ({ ...f, from: 'lint' })));
  } catch (e) { notes.push('lint failed: ' + (e && e.message ? e.message : String(e))); }
  try {
    // `queues` comes from the caller for the same reason runAudit takes it there: queue.mjs
    // imports this file. Without rows the stale-button check is skipped, and runAudit says so in
    // its own notes rather than reading as "no buttons are stale".
    const r = runAudit({ apply: false, days: a.days, queues: a.queues, local: a.local });
    auditTotal = r.findings.length;
    all = all.concat(r.findings.map(f => ({ ...f, from: 'audit' })));
  } catch (e) { notes.push('audit failed: ' + (e && e.message ? e.message : String(e))); }
  all.sort((x, y) => (rank[x.severity] ?? 3) - (rank[y.severity] ?? 3));
  /* One per KIND, not the first N by severity. The plain top-3 filled itself with three copies of
   * button-without-prep — same rule, same wording, three different task numbers — and pushed two
   * other kinds of problem off the list entirely. A reader given three instances of one rule learns
   * less than one given three rules, so each kind appears once with its remaining count beside it. */
  const byId = new Map();
  for (const f of all) if (!byId.has(f.id)) byId.set(f.id, f);
  const top = [...byId.values()].slice(0, limit).map(f => ({
    from: f.from, id: f.id, severity: f.severity, what: f.what, fix: f.fix,
    law: f.law, lawSince: f.lawSince || null, lawDeclared: !!f.lawDeclared,
    project: f.project || null, task: f.task || null, role: f.role || null,
    alsoLikeThis: all.filter(x => x.id === f.id).length - 1,
  }));
  return {
    total: all.length, kinds: byId.size, lint: lintTotal, audit: auditTotal, shown: top.length,
    findings: top, notes,
    // Stated, not implied: the caller sees a short list and must not read it as the whole list.
    hint: all.length > top.length
      ? `${all.length - top.length} more finding(s)` +
        (byId.size > top.length ? ` in ${byId.size - top.length} further kind(s)` : ' of the kinds above') +
        ' — hub lint / hub audit for all of them'
      : null,
  };
}

/* What a writing command does to a hub before it runs: its directories, the node-local ignore
 * lines in .git/info/exclude (HUB_GITIGNORE says why there and not .gitignore), and HUBD.md when
 * the installed version changed. Read-only commands never call it (cli.mjs). It used to also unlink
 * every .tmp.* older than a minute, which made `hub gc` list none: the dry run deleted them before
 * looking. Stale tmp files are gc's litter class now, removed with --apply like the rest. */
export function ensureProtocol(force) {
  try {
    fs.mkdirSync(HUB, { recursive: true });
    ensureHubDirs();
    ensureLocalIgnores();
  } catch {}
  const body = shippedProtocol();
  if (body == null) return { ok: false };
  const target = path.join(HUB, 'HUBD.md');
  let cur = '';
  try { cur = fs.readFileSync(target, 'utf8'); } catch {}
  const curVer = (cur.match(/hubd-protocol v([0-9][0-9A-Za-z.\-]*)/) || [])[1] || null;
  if (!force && curVer === VERSION) return { ok: true, version: VERSION, wrote: false, current: curVer };
  const stamp = `<!-- hubd-protocol v${VERSION} — GENERATED from the installed hubd; do not edit. Team rules go in AGENTS.md. Refresh: hub upgrade -->\n\n`;
  try { atomicWrite(target, stamp + body); }
  catch { return { ok: false }; }
  return { ok: true, version: VERSION, wrote: true, from: curVer };
}

// The Harvest Protocol prompt (the paste-able block inside the shipped HARVEST.md) — served
// via the MCP `harvest` prompt and `hub harvest`, so the prompt travels with the package and
// nobody has to fetch it from the repo.
export function harvestPrompt() {
  let md;
  try { md = fs.readFileSync(new URL('../../HARVEST.md', import.meta.url), 'utf8'); }
  catch { return null; }
  const m = md.match(/```[a-z]*\n([\s\S]*?)\n```/);   // first fenced block = the paste-able prompt
  return (m ? m[1] : md).trim();
}

function openTaskCount(slug) {
  try { return loadTasks().tasks.filter(t => t.project === slug && t.status === 'open').length; }
  catch { return 0; }
}

export function runSync(a) {
  const author = requireAuthor(a.agent, 'agent');
  const dir = a.path;
  // Two different mistakes, two different messages — "path does not exist: undefined"
  // told a caller who forgot the argument nothing about what to fix.
  if (!dir) throw new Error('path required: absolute path to the project folder');
  if (!fs.existsSync(dir)) throw new Error('path does not exist: ' + dir);
  const pname = a.name || path.basename(dir);
  const slug = slugify(pname);
  const git = gitFacts(dir);
  const markers = markerFiles(dir);
  const prev = readCard(pname);
  const oldDigest = digestOf(prev);
  const digest = a.digest || oldDigest || '_no digest yet — pass one on the next sync_';

  // Auto-detect project metrics (version, test count) and git diff since last sync.
  // The baseline is the lastCommitAt this function wrote into "## Facts (auto)" last
  // time — read it back from that section only, so a hand-written line elsewhere in
  // the card can't be mistaken for it.
  const prevFacts = prev ? (prev.split('## Facts (auto)')[1] || '') : '';
  const prevLastCommitAt = (prevFacts.match(/last commit: ([^\n]+)/) || [])[1] || null;
  const diff = git ? gitDiffSummary(dir, prevLastCommitAt) : null;
  // Only report movement when we had a real baseline to compare against.
  const hasNew = !!(diff && diff.sinceLastSync && diff.newCommits > 0);
  const metrics = projectMetrics(dir);

  const lim = cardLimits();
  if (a.digest) assertDigestSize(String(a.digest).trim(), lim);
  if (a.digest && oldDigest && a.digest.trim() !== oldDigest) {
    appendHistory(slug, `\n---\n### until ${now()} (sync by ${author})\n${oldDigest}\n`);
  }

  const frontmatter = cardFrontmatter(prev);
  const preserved = cardPreservedSections(prev, new Set(['## Digest', '## Facts (auto)']));
  const ownerBody = prev ? preserved : cardScaffold();   // new card → scaffold template; existing → keep its sections verbatim
  const card = frontmatter +
    `# ${pname}\n\n` +
    `- slug: ${slug}\n- path: ${dir}\n- synced: ${now()} by ${author}\n\n` +
    `## Digest\n\n${digest}\n\n` +
    (ownerBody ? ownerBody + '\n' : '') +
    `## Facts (auto)\n\n` +
    `- open tasks: ${openTaskCount(slug)}\n` +
    (metrics ? Object.entries(metrics).map(([k, v]) => `- ${k}: ${v}`).join('\n') + '\n' : '') +
    (hasNew ? `- since last sync: ${diff.newCommits} commit(s)${diff.filesChanged ? ', ' + diff.filesChanged + ' file(s)' : ''}${diff.insertions !== null ? ', +' + diff.insertions : ''}${diff.deletions !== null ? '/-' + diff.deletions + ' lines' : ''}\n` : '') +
    // A repository without a commit has no date and no log: it says so, not "last commit: " over an empty block.
    (git ? `- branch: ${git.branch} · uncommitted: ${git.dirty} · ` +
      (git.lastCommitAt ? `last commit: ${git.lastCommitAt}\n\n\`\`\`\n${git.last10}\n\`\`\`\n` : 'no commits yet\n') : '- no git\n') +
    (markers.length ? `- markers: ${markers.join(', ')}\n` : '');
  const rot = rotateCardOverflow(card, slug, author, lim);
  atomicWrite(cardPath(pname), rot.text);
  const diffText = hasNew ? ` (${diff.newCommits} new commits, +${diff.insertions || 0}/-${diff.deletions || 0})` : '';
  const digestMoved = !prev || (a.digest && a.digest.trim() !== oldDigest);
  journalAppend({ ts: now(), project: slug, agent: author, kind: 'sync', text: 'synced' + (a.digest ? ' with digest' : '') + diffText,
    card: cardTrace(prev, rot.text, digestMoved ? ['Digest', 'Facts (auto)'] : ['Facts (auto)'], 'sync', rot.moved) });
  return { ok: true, project: slug, card: cardPath(pname), gitSeen: !!git, newCommits: hasNew ? diff.newCommits : 0, metrics,
    ...(rot.moved.length ? { rotated: rot.moved } : {}),
    hint: a.digest ? undefined : 'Card kept old/empty digest — pass digest="..." to write your summary.' };
}

export function runCardSet(a) {
  const author = requireAuthor(a.by, 'by');
  const pname = a.project || a.name;
  if (!pname) throw new Error('project required');
  const patching = (Array.isArray(a.replace) && a.replace.length) || (a.appendLine != null && String(a.appendLine).trim());
  if (patching && a.digest && String(a.digest).trim()) throw new Error('pass either digest (replace the whole text) or replace/appendLine (patch it), not both');
  if (!patching && (!a.digest || !String(a.digest).trim())) throw new Error('digest required (or replace: [{from, to}] / appendLine to patch the existing one)');
  const slug = slugify(pname);
  const prev = readCard(pname);
  const oldDigest = digestOf(prev);
  /* A dated line is an event, and an event belongs in the journal. This is how a snapshot turns
   * into a log one honest-looking line at a time: 57 dated lines had accumulated in one card, each
   * of them a hub_report that was never filed, and the card then answered "what is true now" with
   * three weeks of history. Refused at the door, naming where the text goes. */
  if (a.appendLine != null && /^\s*[-*+]?\s*(?:\d{4}-\d{2}-\d{2}|\d{2}[./]\d{2}[./]\d{2,4})\b/.test(String(a.appendLine))) {
    throw new Error('appendLine starts with a date, so it is an event, not state: file it with hub_report ' +
      '(FACT: / DECIDE: / COMM:), which writes the right card section AND the journal. ' +
      'A card is the snapshot — "what is true now" — and a dated line is what makes it stop being one.');
  }
  let digest, patched = null;
  if (patching) { patched = patchDigest(oldDigest, a); digest = patched.text; }
  else digest = String(a.digest).trim();
  const lim = cardLimits();
  assertDigestSize(digest, lim);
  if (oldDigest && digest !== oldDigest) {
    appendHistory(slug, `\n---\n### until ${now()} (card set by ${author})\n${oldDigest}\n`);
  }
  const preserved = cardPreservedSections(prev, new Set(['## Digest']));
  const ownerBody = prev ? preserved : cardScaffold();   // new card → scaffold template; existing → keep its sections verbatim
  /* The meta block is rewritten, and the folder hub_sync recorded in it is not this write's to
   * drop: it is how hub_context resolves a checkout "via path". Without it a patched card read as
   * a guess from the folder name until the next sync. */
  const recordedPath = cardRecordedPath(prev);
  const card = cardFrontmatter(prev) +
    `# ${pname}\n\n` +
    `- slug: ${slug}\n${recordedPath ? `- path: ${recordedPath}\n` : ''}- set: ${now()} by ${author}\n\n` +
    `## Digest\n\n${digest}\n\n` +
    (ownerBody ? ownerBody + '\n' : '');
  const rot = rotateCardOverflow(card, slug, author, lim);
  atomicWrite(cardPath(pname), rot.text);
  cardLogAppend({ ts: now(), project: slug, agent: author, kind: 'note',
    text: (patched ? 'card patched: ' + patched.applied.map(p => p.appendLine ? '+ ' + p.appendLine.slice(0, 40) : `"${p.from.slice(0, 30)}" -> "${p.to.slice(0, 30)}"`).join('; ')
                   : 'card set: ' + digest.split('\n')[0].slice(0, 80)).slice(0, 160),
    card: cardTrace(prev, rot.text, ['Digest'], patched ? 'patch' : 'set', rot.moved) });
  return { ok: true, project: slug, card: cardPath(pname), bytes: Buffer.byteLength(digest, 'utf8'),
    ...(patched ? { patched: patched.applied, digest } : {}), ...(rot.moved.length ? { rotated: rot.moved } : {}) };
}

/** One `rel:slug` link, as the CLI and the tool take it: `depends_on:ledger`, or an object
 *  `{rel: [slug, ...]}`; several in an array. Returns `[{rel, target}]`. */
function parseCardLinks(link) {
  const out = [];
  const one = (rel, target) => {
    const r = String(rel).trim(), t = String(target).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(r) || r === 'kind') throw new Error(`link relation "${r}": letters, digits, _ and - only, and not "kind" (hub_graph lists the relations in use)`);
    if (!t) throw new Error(`link ${r}: a target slug is needed (${r}:<slug>)`);
    out.push({ rel: r, target: t });
  };
  const eat = (x) => {
    if (x == null || x === '') return;
    if (Array.isArray(x)) { for (const y of x) eat(y); return; }
    if (typeof x === 'object') { for (const [rel, ts] of Object.entries(x)) for (const t of [].concat(ts)) one(rel, t); return; }
    const m = String(x).match(/^([A-Za-z0-9_-]+)[:=](.+)$/);
    if (!m) throw new Error(`link expects <rel>:<slug> (depends_on:ledger), got: ${x}`);
    for (const t of m[2].split(',')) if (t.trim()) one(m[1], t);
  };
  eat(link);
  return out;
}

/* ── hub card link: a typed edge on a PROJECT card ──
 *
 * `hub resource set --link rel:slug` writes the edges of a resource card; the graph reads the
 * frontmatter of project cards as well (buildGraph), but nothing wrote an edge there, and most
 * project cards have no frontmatter at all. A project that depends on another is exactly the fact
 * the cross-project review reads, so it needs a verb. The block is made if the card has none,
 * targets are unioned with what the relation already holds, and everything outside the block —
 * the title, the meta lines, every section — is left byte for byte. A target that is neither a
 * project card (an alias counts) nor a resource card is refused: an edge to a typo is not in the
 * graph, and nothing would ever say so. */
export function runCardLink(a = {}) {
  const by = requireAuthor(a.by, 'by');
  const pname = a.project || a.name;
  if (!pname) throw new Error('project required: hub card link <project> <rel>:<slug> --by <you>');
  const slug = canonProject(pname);
  const prev = readCard(slug);
  if (prev == null) throw new Error(`no project card "${slug}": a link is written on an existing project card (hub card ${slug} -m "<digest>" --by <you> makes one)`);
  const links = parseCardLinks(a.link ?? a.links ?? a.edges);
  if (!links.length) throw new Error('link required: <rel>:<slug>, e.g. hub card link ' + slug + ' depends_on:<project> --by <you>');
  const want = new Map();                      // rel -> [target slug, in the order given]
  for (const { rel, target } of links) {
    const t = slugify(target), c = canonProject(t);
    const known = fs.existsSync(cardPath(c)) ? c : fs.existsSync(resourcePath(t)) ? t : null;
    if (!known) throw new Error(`unknown link target "${target}": there is no project card and no resource card of that slug, so the edge would point at nothing (hub resource list, hub cards)`);
    if (known === slug) throw new Error(`${slug} cannot be linked to itself`);
    const list = want.get(rel) || want.set(rel, []).get(rel);
    if (!list.includes(known)) list.push(known);
  }
  const fm = cardFrontmatter(prev);
  const lines = fm ? fm.split('\n').slice(0, -1) : ['---', '---'];   // fm ends in a newline: drop the empty tail
  const close = lines.length - 1;
  const body = [...lines.slice(1, close)];
  const added = [];
  for (const [rel, targets] of want) {
    const at = body.findIndex(l => new RegExp(`^${rel}:`).test(l));
    const have = new Set(at === -1 ? [] : extractLinks(body[at].replace(/^[^:]*:\s?/, '')));
    const fresh = targets.filter(x => !have.has(x));
    if (!fresh.length) continue;
    const text = fresh.map(x => `[[${x}]]`).join(', ');
    if (at === -1) body.push(`${rel}: ${text}`);
    else {
      const cur = body[at].replace(/\s+$/, '');
      body[at] = /^[^:]*:\s*$/.test(cur) ? `${rel}: ${text}` : `${cur}, ${text}`;
    }
    for (const x of fresh) added.push({ rel, to: x });
  }
  if (!added.length) return { ok: true, project: slug, card: cardPath(slug), unchanged: true, added: [] };
  const next = ['---', ...body, '---'].join('\n') + '\n' + prev.slice(fm.length);
  atomicWrite(cardPath(slug), next);
  cardLogAppend({ ts: now(), project: slug, agent: by, kind: 'note',
    text: ('card link: ' + added.map(x => `${x.rel} → ${x.to}`).join(', ')).slice(0, 160),
    card: cardTrace(prev, next, ['frontmatter'], 'link') });
  return { ok: true, project: slug, card: cardPath(slug), added };
}

// Create/update a resource card. Structured attrs (type/address/os/provider/status) and
// typed edges (a.edges = {rel:[slug,...]}) land in frontmatter; edges UNION with existing
// targets (append-friendly). Body = one-line ## Digest + any hand sections, preserved.
export function runResourceSet(a) {
  const author = requireAuthor(a.by, 'by');
  const name = a.slug || a.name || a.resource;
  if (!name) throw new Error('resource slug required');
  const slug = slugify(name);
  const prev = readResource(name);
  const pairs = parseFront(prev);
  const set = (k, v) => { const p = pairs.find(x => x.key === k); if (p) p.value = v; else pairs.push({ key: k, value: v }); };
  if (!pairs.find(p => p.key === 'kind')) pairs.unshift({ key: 'kind', value: 'resource' });
  for (const [k, v] of [['type', a.type], ['address', a.address], ['os', a.os], ['provider', a.provider], ['status', a.status]])
    if (v != null && v !== '') set(k, String(v));
  /* Open attributes: a role card needs repo / base / plan / idle_min, which no fixed list could
   * anticipate. One line per key in the frontmatter, the same place the fixed ones live, so a
   * reader (and grep) sees every attribute of the card in one block. An empty value removes the
   * key. `kind` is the card class, not an attribute, and a value may not break the line it sits
   * on — the frontmatter is parsed one line per key. */
  if (a.attrs && typeof a.attrs === 'object') {
    for (const [k, v] of Object.entries(a.attrs)) {
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(k) || k === 'kind') throw new Error(`attribute name "${k}" — lowercase letters, digits and _ only, and not "kind"`);
      const val = v == null ? '' : String(v);
      if (/[\r\n]/.test(val)) throw new Error(`attribute ${k}: one line only`);
      if (val === '') { const i = pairs.findIndex(p => p.key === k); if (i !== -1) pairs.splice(i, 1); }
      else set(k, val);
    }
  }
  if (a.edges) for (const rel of Object.keys(a.edges)) {
    const targets = new Set(extractLinks((pairs.find(p => p.key === rel) || {}).value || ''));
    for (const t of a.edges[rel]) targets.add(slugify(t));
    set(rel, [...targets].map(s => `[[${s}]]`).join(', '));
  }
  const oldDigest = prev ? digestOf(prev) : null;
  const digest = (a.digest != null && String(a.digest).trim()) || oldDigest || '<what this is, in one line>';
  if (prev && oldDigest && a.digest != null && String(a.digest).trim() && String(a.digest).trim() !== oldDigest) {
    appendHistory('resource-' + slug, `\n---\n### until ${now()} (resource set by ${author})\n${oldDigest}\n`);
  }
  const preserved = cardPreservedSections(prev, new Set(['## Digest']));
  const card = frontToText(pairs) +
    `# ${name}\n\n` +
    `- slug: ${slug}\n- set: ${now()} by ${author}\n\n` +
    `## Digest\n\n${digest}\n\n` +
    (preserved ? preserved + '\n' : '');
  // A set that changes nothing is not an event. The same resource was "set" twice in ten hours
  // with byte-identical content, and both lines sat in the next agent's hub_whatsnew where two
  // real entries were (task maple-83). Compared with the set-stamp masked, because that is
  // the only line this write would have changed; the file is left alone too, so the mesh does not
  // carry a commit whose whole content is a new timestamp.
  const stripStamp = (s) => String(s || '').replace(/^- set: .*$/m, '- set: <stamp>');
  if (prev && stripStamp(card) === stripStamp(prev)) return { ok: true, resource: slug, card: resourcePath(name), unchanged: true };
  fs.mkdirSync(RESOURCES, { recursive: true });
  atomicWrite(resourcePath(name), card);
  journalAppend({ ts: now(), project: slug, agent: author, kind: 'resource', text: 'resource set: ' + slug });
  return { ok: true, resource: slug, card: resourcePath(name) };
}

export function runResourceList(a = {}) {
  const out = [];
  try {
    for (const f of fs.readdirSync(RESOURCES)) {
      if (!f.endsWith('.md')) continue;
      const attrs = {}; for (const p of parseFront(fs.readFileSync(path.join(RESOURCES, f), 'utf8'))) attrs[p.key] = p.value;
      if (a.type && attrs.type !== a.type) continue;
      out.push({ slug: f.replace(/\.md$/, ''), type: attrs.type || 'resource', status: attrs.status || null, address: attrs.address || null });
    }
  } catch {}
  out.sort((x, y) => (x.slug < y.slug ? -1 : 1));
  return { count: out.length, resources: out };
}

export function runRoleOff(a = {}) {
  const author = requireAuthor(a.by, 'by');
  // slugify('') is a default name, not nothing: the empty argument is caught before it
  if (!String(a.role || '').trim()) throw new Error('role required: the role to switch off');
  if (!String(a.heir || '').trim()) throw new Error('--heir required: the role that takes its open tasks and anything addressed to it');
  const role = slugify(a.role), heir = slugify(a.heir);
  if (heir === role) throw new Error('the heir must be another role');
  const why = String(a.why || '').trim();
  if (!why) throw new Error('--why required: the owner\'s word that switched it off');
  if (/[\r\n]/.test(why)) throw new Error('--why: one line');
  const reg = roleRegistry();
  const h = reg.get(heir);
  if (!h) throw new Error(`no role "${heir}" on record: the heir must be a declared role (hub resource list --type role)`);
  if (h.status === 'off') throw new Error(`the heir ${heir} is itself switched off`);
  const keep = new Set((a.keep || []).map(String));
  const since = now();
  runResourceSet({ slug: role, type: 'role', status: 'off', attrs: { off_since: since, heir: `[[${heir}]]`, off_why: why }, by: author });
  const moved = [], kept = [];
  for (const t of loadTasks().tasks) {
    if (t.status !== 'open' || !t.assignee || slugify(t.assignee) !== role) continue;
    if (keep.has(String(t.id))) { kept.push(t.id); continue; }
    runTaskUpdate({ id: t.id, assignee: heir, by: author });
    moved.push(t.id);
  }
  journalAppend({ ts: now(), project: reg.get(role)?.project || 'general', agent: author, kind: 'note',
    text: `role ${role} switched off (${why}); heir ${heir}; ${moved.length} open task(s) handed over${kept.length ? ', ' + kept.length + ' kept' : ''}` });
  return { ok: true, role, heir, since, why, moved, kept };
}

export function runRoleOn(a = {}) {
  const author = requireAuthor(a.by, 'by');
  if (!String(a.role || '').trim()) throw new Error('role required: the role to switch on');
  const role = slugify(a.role);
  const off = roleOffState(role);
  if (!off || off.status !== 'off') throw new Error(`role ${role} is not switched off`);
  runResourceSet({ slug: role, status: 'live', attrs: { off_since: '', heir: '', off_why: '' }, by: author });
  journalAppend({ ts: now(), project: roleRegistry().get(role)?.project || 'general', agent: author, kind: 'note',
    text: `role ${role} switched on; its tasks stay with ${off.heir || 'whoever holds them'}` });
  return { ok: true, role, was: off };
}

export function runResourceGet(a) {
  const name = a.slug || a.resource;
  const card = readResource(name);
  if (!card) throw new Error('no resource: ' + name + ' (create with: hub resource set ' + slugify(name || '') + ')');
  const slug = slugify(name);
  const g = buildGraph();
  return { card, out: g.edges.filter(e => e.from === slug), in: g.edges.filter(e => e.to === slug) };
}

export function runGraph(a = {}) {
  const g = buildGraph();
  let edges = g.edges;
  if (a.project) { const s = slugify(a.project); edges = edges.filter(e => e.from === s || e.to === s); }
  if (a.type) edges = edges.filter(e => (g.nodes[e.from] && g.nodes[e.from].type === a.type) || (g.nodes[e.to] && g.nodes[e.to].type === a.type));
  const dangling = g.edges.filter(e => !g.nodes[e.to]);
  return { nodes: g.nodes, edges, dangling };
}

/** The reflection digest of one project (reflect.mjs → reflectDigest), over a window. */
export function runReflect(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub reflect --project <project>');
  if (a.level != null && !LEVELS.includes(a.level)) throw new Error(`level "${a.level}" is not one of ${LEVELS.join(' | ')}`);
  const sinceMs = sinceToMs(a.since ?? '7d');
  const set = projectSlugSet(a.project);
  const entries = [];
  for (const e of reflectEntries(sinceMs)) if (set.has(e.project) && parseTs(e.ts).getTime() >= sinceMs) entries.push(e);
  entries.sort((x, y) => parseTs(x.ts) - parseTs(y.ts));
  return { project: canonProject(a.project), since: new Date(sinceMs).toISOString().slice(0, 16).replace('T', ' '),
    ...reflectDigest(entries, { level: a.level ?? null }) };
}

/** The candidates for a project's laws over a window (default 7 days), with the laws it has. */
export function runPromote(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub reflect --promote --project <project>');
  const sinceMs = sinceToMs(a.since ?? '7d');
  const set = projectSlugSet(a.project);
  const entries = [];
  for (const e of reflectEntries(sinceMs)) {
    const ms = set.has(e.project) ? parseTs(e.ts).getTime() : NaN;
    if (ms >= sinceMs) entries.push({ e, ms });
  }
  entries.sort((x, y) => x.ms - y.ms);
  const said = [], rejected = [];
  for (const { e, ms } of entries) {
    if (e.law && (e.law.verdict === 'rejected' || e.law.verdict === 'retired') && e.law.rule) { rejected.push({ rule: e.law.rule, ms, ts: e.ts }); continue; }
    const r = entryReflect(e);
    if (r && r.rule && !isNoRule(r.rule) && !isExampleRule(r.rule)) said.push({ rule: r.rule, role: e.agent || '?', ts: e.ts, ms });
  }
  const laws = projectLaws(a.project);
  return { project: canonProject(a.project), since: new Date(sinceMs).toISOString().slice(0, 16).replace('T', ' '),
    laws, candidates: promoteCandidates(said, { laws: laws.map(l => l.rule), rejected }) };
}

/** The head's verdict on one candidate, by its id: `accept` makes it a law of the project, `reject`
 *  takes it off the list. A project whose head is a role card is the head's to rule on (or a fleet
 *  role's, above the heads); with no head on record, whoever signs.
 *
 *  A head can also DICTATE a law: `rule` is the text itself, and nothing has to have grown it
 *  first. A candidate is a rule two roles said, so a project
 *  whose roles never reflected had no law to accept at all — and the head's own word was the only
 *  way to write one. The right is the same (the head's, or a fleet role's), the line in the card is
 *  the same, and the journal says the law was dictated, not grown. Saying it again is refused with
 *  the law that is already there, so the card holds one line per rule. */
export function runLaw(a = {}) {
  if (!['accept', 'reject'].includes(a.verdict)) throw new Error(`verdict "${a.verdict}" is not one of accept | reject`);
  const by = requireAuthor(a.by, 'by');
  const id = String(a.id ?? '').trim().toLowerCase();
  const dictated = String(a.rule ?? '').replace(/\s+/g, ' ').trim();
  if (!id && !dictated) throw new Error('id required: the candidate\'s id, as hub reflect --promote lists it — or rule, the text of a law the head dictates');
  if (id && dictated) throw new Error('id or rule, not both: a candidate is ruled on by its id, a law the head dictates by its own text');
  const project = canonProject(a.project);
  lawRuler(a.project, by);
  const reason = String(a.reason ?? '').replace(/\s+/g, ' ').trim();

  // The law the head dictates: the same line in the card, the same right, and a journal entry that
  // says where the rule came from — dictated, not grown out of a reflection.
  if (dictated) {
    if (a.verdict !== 'accept') throw new Error(`a law the head dictates is accepted, not rejected: ${dictated.slice(0, 120)}`);
    const already = projectLaws(project).find(l => sameRule(l.rule, dictated));
    if (already) throw new Error(`a law of ${project} already says: ${already.rule}`);
    const prevCard = readCard(project);
    const before = prevCard || cardBaseFor(project);
    const section = liveHeading(before, 'laws');
    fs.mkdirSync(PROJ, { recursive: true });
    const rot = rotateCardOverflow(editSection(before, section, `- ${now()} (${by}): ${dictated}`, 'append'), project, by);
    atomicWrite(cardPath(project), rot.text);
    const trace = cardTrace(prevCard, rot.text, [section], 'law', rot.moved);
    const src = String(a.provenance ?? '').trim();
    journalAppend({ ts: now(), project, agent: by, kind: 'decision',
      law: { verdict: 'accepted', rule: dictated, dictated: true },
      text: `law accepted (dictated): ${dictated.slice(0, 160)}${reason ? ' (' + reason + ')' : ''}${src ? ' · src: ' + src : ''}`,
      ...(trace ? { card: trace } : {}) });
    return { ok: true, project, verdict: 'accepted', rule: dictated, dictated: true, section, card: cardPath(project) };
  }

  const p = runPromote({ project: a.project, since: a.since });
  const c = p.candidates.find(x => x.id === id || x.variants.some(v => ruleId(v.rule) === id));
  if (!c) throw new Error(`no candidate ${id} for ${p.project} since ${p.since}; hub reflect --promote --project ${p.project} lists them`);
  const law = { verdict: a.verdict === 'accept' ? 'accepted' : 'rejected', id: c.id, rule: c.rule, count: c.count, roles: c.by, ...(reason ? { reason } : {}) };
  let section = null, trace = null;
  if (law.verdict === 'accepted') {
    const prevCard = readCard(p.project);
    const before = prevCard || cardBaseFor(p.project);
    section = liveHeading(before, 'laws');
    fs.mkdirSync(PROJ, { recursive: true });
    const rot = rotateCardOverflow(editSection(before, section, `- ${now()} (${by}): ${c.rule}`, 'append'), p.project, by);
    atomicWrite(cardPath(p.project), rot.text);
    trace = cardTrace(prevCard, rot.text, [section], 'law', rot.moved);
  }
  journalAppend({ ts: now(), project: p.project, agent: by, kind: 'decision', law,
    text: `${law.verdict === 'accepted' ? 'law accepted' : 'law candidate rejected'}: ${c.rule.slice(0, 160)}${reason ? ' (' + reason + ')' : ''}`,
    ...(trace ? { card: trace } : {}) });
  return { ok: true, project: p.project, verdict: law.verdict, id: c.id, rule: c.rule, count: c.count, ...(section ? { section, card: cardPath(p.project) } : {}) };
}

/* ── Retiring a law ──
 * Laws were only ever added: the section is never rotated, hub_context hands every law to every
 * role of the project, and one card reached 116 laws, 17 KB, read at the start of every session,
 * until 35 were moved out by hand. A law is retired by its head the way it was accepted: by its id
 * (hub reflect --laws --json lists them) or its text, with a reason. The line goes to the project's
 * history with the reason, the journal says so, and the rule is no candidate again until it is said
 * after the retirement, as a rejected one is. */
export function runLawRetire(a = {}) {
  const by = requireAuthor(a.by, 'by');
  const want = String(a.law ?? '').replace(/\s+/g, ' ').trim();
  if (!want) throw new Error('law required: its id as hub reflect --laws --json lists it, or its text');
  const reason = String(a.reason ?? '').replace(/\s+/g, ' ').trim();
  if (!reason) throw new Error('reason required: why the law is retired (it is kept with the law in the project\'s history)');
  if (!a.project || typeof a.project !== 'string') throw new Error('project required');
  const project = canonProject(a.project);
  lawRuler(a.project, by);
  const card = readCard(project);
  const section = card ? liveHeading(card, 'laws') : null;
  const body = card ? sectionBody(card, section) : null;
  if (body == null) throw new Error(`${project} has no laws`);
  const laws = projectLaws(project);
  const id = want.toLowerCase();
  let hit = laws.filter(l => l.id === id);
  if (!hit.length) hit = laws.filter(l => ruleKey(l.rule) === ruleKey(want));
  if (!hit.length) hit = laws.filter(l => sameRule(l.rule, want));
  if (!hit.length) throw new Error(`no law of ${project} is "${want.slice(0, 120)}"; hub reflect --laws --project ${project} --json lists them with their ids`);
  if (hit.length > 1) throw new Error(`"${want.slice(0, 80)}" matches ${hit.length} laws of ${project}; name one by its id: ` + hit.map(l => `${l.id} ${l.rule.slice(0, 60)}`).join('; '));
  const law = hit[0];
  const lines = body.split('\n');
  const at = lines.findIndex(l => l === law.line);
  if (at === -1) throw new Error(`the law's line moved while it was read; run it again`);
  lines.splice(at, 1);
  const next = editSection(card, section, lines.join('\n').replace(/^\n+|\s+$/g, ''), 'set');
  atomicWrite(cardPath(project), next);
  const hist = appendHistory(project, `\n---\n### law retired ${now()} by ${by}: ${reason}\n${law.line}\n`);
  const trace = cardTrace(card, next, [section], 'law', []);
  journalAppend({ ts: now(), project, agent: by, kind: 'decision',
    law: { verdict: 'retired', id: law.id, rule: law.rule, reason },
    text: `law retired: ${law.rule.slice(0, 160)} (${reason})`, ...(trace ? { card: trace } : {}) });
  return { ok: true, project, verdict: 'retired', id: law.id, rule: law.rule, reason, history: hist, left: laws.length - 1 };
}

export function runGoal(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub goal <project> <task-id> --by <head>');
  const project = canonProject(a.project);
  if (a.task == null && !a.clear) {
    const id = projectGoal(project);
    const tasks = loadTasks().tasks;
    const t = id ? tasks.find(x => String(x.id) === String(id)) : null;
    const closure = id ? goalClosure(tasks, id) : new Set();
    const { list } = eligibleOpen(tasks, { project });
    return { project, goal: id, text: t ? t.text : null, status: t ? t.status : null, open: closure.size,
      ready: list.filter(x => closure.has(String(x.id))).map(x => x.id) };
  }
  const by = requireAuthor(a.by, 'by');
  lawRuler(a.project, by);
  let id = null;
  if (!a.clear) {
    const ref = resolveTaskRef(String(a.task).replace(/^#/, ''), loadTasks().tasks, {});
    if (!ref.known) throw new Error(`no task #${a.task}: a goal is a task the hub holds (an epic, as a rule)`);
    id = ref.id;
  }
  const prevCard = readCard(project);
  const before = prevCard || cardBaseFor(project);
  const section = liveHeading(before, 'goal');
  fs.mkdirSync(PROJ, { recursive: true });
  const next = editSection(before, section, id ? `#${id} (set ${now()} by ${by})` : '(none)', 'set');
  atomicWrite(cardPath(project), next);
  const trace = cardTrace(prevCard, next, [section], 'goal', []);
  journalAppend({ ts: now(), project, agent: by, kind: 'decision', goal: id,
    text: id ? `goal of ${project}: #${id}${a.reason ? ' (' + String(a.reason).trim() + ')' : ''}` : `goal of ${project} cleared`, ...(trace ? { card: trace } : {}) });
  return { ok: true, project, goal: id };
}

/* ── Writing into one section of a card ──
 * Until now a tool could write exactly two things: the digest (hub_card_set) and the four
 * sections the report router owns (Decisions, Facts & hypotheses, Communication, Next step).
 * Gates, Metrics, Market and every hand-written section were reachable only by editing raw
 * markdown — which is precisely the operation that once ate curated content (the 0.1.6
 * section-loss fix). So: one tool that appends a line to ANY section, through the same
 * editSection used by reports, which preserves everything around it and creates the heading
 * when it is missing.
 *
 * `section` takes a KEY from sections.json ('gates') or a literal heading ('Gates', and on a
 * localised hub its translation) — an agent should not have to know which of the two it is
 * holding. An unknown name is not an error: hand sections are legitimate, so it is created —
 * but the result says `created: true`, because a typo silently growing a second, nearly
 * identical section is the failure mode here.
 *
 * `provenance` is the beginning of the answer to "was this still true when you read it": it
 * records where a line came from, next to the date it was written. */
export function runSectionAdd(a = {}) {
  const project = a.project || a.name;
  if (!project) throw new Error('project required');
  const raw = String(a.text ?? '').trim();
  if (!raw) throw new Error('text required: the one line to append');
  const by = requireAuthor(a.by ?? a.agent, 'by');
  const cfg = sectionsConfig();
  const want = String(a.section ?? '').trim();
  if (!want) throw new Error('section required: a key (' + cfg.map(s => s.key).join(' | ') +
    ') or a literal heading as it appears in the card');
  const literal = want.replace(/^#+\s*/, '');
  // A key, or ANY heading that means a key (configured, default English, declared alias), lands in
  // the section this card already has for it — never a second one beside it (task maple-112).
  const key = (cfg.find(s => s.key === want.toLowerCase())
    || cfg.find(s => sectionHeadings(s.key).some(h => h.toLowerCase() === literal.toLowerCase())) || {}).key;

  const slug = slugify(project);

  /* The laws section is not a free-text section: a line in it IS a law, and a law has a head and a
   * date in the hub's own format. So it goes through the same door as `hub reflect --law` — the
   * head's right, one line per rule, a decision in the journal — instead of a bare dated line that
   * projectLaws could not read, and that hub_context handed back to every role with the date
   * inside the rule. */
  if (key === 'laws') {
    if (a.mode === 'set') throw new Error(`the laws section holds laws; --set would drop the others — one at a time: hub reflect --law "<text>" --project ${project} --by <head>`);
    const before = readCard(project) || cardBaseFor(project);
    const heading = liveHeading(before, 'laws');
    const created = !hasHeading(before, heading);
    const law = runLaw({ project, rule: raw, verdict: 'accept', by, provenance: a.provenance });
    return { ok: true, project: law.project, section: law.section || heading, created, card: law.card, law: law.rule };
  }

  const prevCard = readCard(project);
  const before = prevCard || cardBaseFor(project);
  const heading = key ? liveHeading(before, key) : literal;
  const created = !hasHeading(before, heading);
  const line = `- ${now()}: ${raw}` + (a.provenance ? ` · src: ${String(a.provenance).trim()}` : '');
  const after = editSection(before, heading, line, a.mode === 'set' ? 'set' : 'append');
  fs.mkdirSync(PROJ, { recursive: true });
  // The fourth way to grow a card, and the one 0.9.23 missed: report, sync and card-set rotate on
  // write, and a section fed only through here grew without bound on every node it synced to.
  const rot = rotateCardOverflow(after, slug, by);
  atomicWrite(cardPath(project), rot.text);
  /* A "## Handoff <agent>" line is a handoff whichever tool wrote it, and its entry keeps the whole
   * text: the section is replaced on the next write, so the journal is the only place it survives. */
  const ho = handoffAgent(heading);
  (ho ? journalAppend : cardLogAppend)({ ts: now(), project: slug, agent: by, kind: ho ? 'handoff' : 'note',
    text: ho ? (ho.toLowerCase() === by.toLowerCase() ? raw : `${heading}: ${raw}`) : `${heading}: ${raw.slice(0, 100)}`,
    card: cardTrace(prevCard, rot.text, [heading], 'section', rot.moved) });
  return { ok: true, project: slug, section: heading, created, card: cardPath(project),
    ...(rot.moved.length ? { rotated: rot.moved } : {}) };
}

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

const OPERATOR_SCAFFOLD = [
  '## Rhythm',
  '',
  '<when the work actually happens; strong days and dead days>',
  '',
  '## Interface',
  '',
  '<how to talk to this human: framing that works, batching, one question or several>',
  '',
  '## Boundaries',
  '',
  '<what is never collected or structured. Agents READ this section and never edit it.>',
  '',
].join('\n');

export function runOperatorGet() {
  const card = readCard('operator');
  if (card) return { exists: true, card, path: cardPath('operator') };
  return { exists: false, card: null, path: cardPath('operator'),
    hint: 'no operator card yet. Create it with hub_card_set({project:"operator", digest:"<who this is in the system>", by:"..."}) — ' +
      'then fill Rhythm / Interface / Boundaries with hub_section_add. Boundaries is the owner\'s section: agents read it, never edit it.',
    scaffold: OPERATOR_SCAFFOLD };
}

/** The constitution, and the one shape an amendment may take. `teamRoot` is passed IN by the
 *  caller (the CLI and the server both resolve it) — core has no business walking directories. */
export function rulesFilePath(teamRoot) {
  const candidates = [path.join(HUB, 'AGENTS.md')];
  if (teamRoot && teamRoot !== HUB) candidates.push(path.join(teamRoot, 'AGENTS.md'));
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch {} }
  return null;
}

export function runRules(a = {}) {
  const file = rulesFilePath(a.teamRoot) || path.join(HUB, 'AGENTS.md');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  if (!a.append) {
    return { file, exists: !!text, text: text || null,
      ...(text ? {} : { hint: 'no AGENTS.md in this hub — run hub init, or write the team rules there. hubd mechanics live in the generated HUBD.md; AGENTS.md is for the rules YOU set.' }) };
  }
  const by = requireAuthor(a.by, 'by');
  const line = String(a.append).trim();
  if (!line) throw new Error('append: nothing to add');
  const HEAD = '## Amendments';
  // Appended, never edited in place: an amendment that rewrites an existing rule destroys the
  // record of what the rule USED to say, which is exactly what an incident needs to quote.
  const body = `- ${now()} (${by}): ${line}`;
  const next = text.includes(HEAD)
    ? editSection(text, 'Amendments', body, 'append')
    : (text.replace(/\s*$/, '') + `\n\n${HEAD}\n\n${body}\n`);
  atomicWrite(file, next);
  journalAppend({ ts: now(), project: 'general', agent: by, kind: 'decision', text: 'rules amended: ' + line.slice(0, 120) });
  return { ok: true, file, appended: body };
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

/* One task by id — the counterpart hub_resource_get always had and tasks did not. Without it,
 * knowing a number but not its project meant guessing project × status combinations against
 * hub_task_list (three wasted calls, in the session that filed this). Returns the dependency
 * edges in BOTH directions, since "what is this waiting on / what waits on it" is the question
 * that follows every lookup of a single task. */
/* ── holds: what must be true for a project's goal (holds.mjs) ──────────────────────────────
 * The holds live on the goal task, so they travel with it between nodes as its other fields do
 * and are gone from view when the goal moves to another task. Numbers are never reused: a hold
 * taken off the list is marked dropped and keeps its number, so "hold 7" means one statement
 * for as long as the goal lives. */
function goalTaskOf(projectName) {
  const project = canonProject(projectName);
  const id = projectGoal(project);
  if (!id) throw new Error(`${project} has no goal: holds are what must be true for the goal, so set it first (hub goal ${project} <task-id> --by <head>)`);
  const db = loadTasks();
  const t = db.tasks.find(x => String(x.id) === String(id));
  if (!t) throw new Error(`the goal of ${project} is #${id}, and the hub holds no such task`);
  return { project, t };
}
const holdsOf = (t) => Array.isArray(t.holds) ? t.holds : [];
function writeHolds(t, holds, author) {
  const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
  appendTaskEvent(signTaskEvent({ ts: stampAfter(t), node: origin.node, ev: 'set', id: origin.id, keyed: 'origin', patch: { holds } }, author));
  rebuildTaskCache();
}

/** The holds of a project's goal, the gap first. Read-only. */
export function runHolds(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub holds <project>');
  const { project, t } = goalTaskOf(a.project);
  const s = holdsSummary(holdsOf(t));
  return { project, goal: t.id, text: t.text, total: s.total, counts: s.counts, gap: s.gap, rows: s.rows,
    how: 'A reading is the writer\'s own statement: it waits for the words of the one who decides (said). UNCHECKED is a risk nobody looks at: give it a check, or have it accepted. ' +
      'hub holds run <project> runs the machine checks whose folder is on this node.' };
}

/** Write one hold: a new one (no `n`), a change to one (`n`), or its removal from the list
 *  (`drop` with a reason). The head's, or a fleet role's, as the goal itself is. */
export function runHoldSet(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required');
  const author = requireAuthor(a.by, 'by');
  return withLock(TASK_EVENTS, () => {
    const { project, t } = goalTaskOf(a.project);
    lawRuler(project, author, 'the holds of the goal');
    const holds = holdsOf(t).map(h => ({ ...h }));
    const n = a.n == null || a.n === '' ? null : Number(a.n);
    const prev = n == null ? null : holds.find(h => h.n === n);
    if (n != null && !prev) throw new Error(`no hold ${a.n} on the goal #${t.id} of ${project} (hub holds ${project})`);
    if (prev && prev.dropped) throw new Error(`hold ${n} was dropped ${prev.dropped.ts} by ${prev.dropped.by}: ${prev.dropped.why}. A dropped hold stays dropped; write the statement as a new one.`);
    if (a.drop != null && a.drop !== false) {
      if (!prev) throw new Error('drop: n required: the number of the hold to take off the list');
      const why = String(a.drop === true ? '' : a.drop).replace(/\s+/g, ' ').trim();
      if (!why) throw new Error('drop: the reason required: a statement that had to be true stops being required for a reason, and the list keeps it');
      prev.dropped = { by: author, ts: now(), why };
      writeHolds(t, holds, author);
      journalAppend({ ts: now(), project, agent: author, kind: 'decision', text: `hold ${n} of the goal #${t.id} dropped: ${cutTo(prev.text, 100)} (${cutTo(why, 120)})` });
      return { ok: true, project, goal: t.id, n, dropped: true };
    }
    const shape = checkHold(a, prev, HOLD_LIMITS);
    assertProse(shape.text, 'hold');
    if (shape.kind === 'machine') {
      if (/[\r\n]/.test(String(a.check ?? ''))) throw new Error('hold: check is one line (it runs with sh -c)');
      if (TRIVIAL_ACCEPT.test(shape.check)) throw new Error(`hold: check "${shape.check}" cannot fail, so it shows nothing; name the command that fails when the statement stops being true`);
      const tail = acceptMuteTail(shape.check);
      if (tail) throw new Error(`hold: check: ${acceptMuteWhy(tail)}`);
      const bashOnly = acceptBashOnly(shape.check);
      if (bashOnly) throw new Error(`hold: check: ${acceptBashOnlyWhy(bashOnly)}`);
    }
    let rec;
    if (prev) {
      // a new way to check it, or a new command, makes the last result evidence of nothing
      const sameCheck = prev.kind === shape.kind && prev.check === shape.check && prev.dir === shape.dir;
      for (const k of ['text', 'said', 'kind', 'check', 'dir', 'human', 'unchecked']) delete prev[k];
      Object.assign(prev, shape, { by: author, ts: now() });
      if (!sameCheck) delete prev.last;
      rec = prev;
    } else {
      const live = holds.filter(h => !h.dropped).length;
      if (live >= HOLD_LIMITS.holds) throw new Error(`the goal #${t.id} has ${live} holds, ${HOLD_LIMITS.holds} at most: this is the top level of what must be true; the detail belongs to the tasks and their checks`);
      const same = holds.find(h => !h.dropped && h.text.toLowerCase() === shape.text.toLowerCase());
      if (same) throw new Error(`hold ${same.n} already says this; change it with n: ${same.n}`);
      rec = { n: holds.reduce((m, h) => Math.max(m, h.n), 0) + 1, ...shape, by: author, ts: now() };
      holds.push(rec);
    }
    writeHolds(t, holds, author);
    journalAppend({ ts: now(), project, agent: author, kind: 'decision',
      text: `hold ${rec.n} of the goal #${t.id} ${prev ? 'changed' : 'added'} [${rec.said ? rec.kind : 'reading, ' + rec.kind}]: ${cutTo(rec.text, 140)}` });
    return { ok: true, project, goal: t.id, hold: rec, added: !prev };
  });
}

/** Run the machine checks of a goal's holds whose folder is on this node, and write what
 *  flipped. A check whose folder is not here is left to the node that has it. Nothing is
 *  written when nothing changed, so it can run from a timer. */
/** Exit code of a machine check that says "not measurable now": skipped, the last result stays. */
export const HOLD_NOT_NOW = 75;
export function runHoldsRun(a = {}) {
  if (!a.project || typeof a.project !== 'string') throw new Error('project required: hub holds run <project>');
  const author = requireAuthor(a.by, 'by');
  const timeoutS = Math.max(1, Math.min(600, Number(a.timeout) || 120));
  const { project, t } = goalTaskOf(a.project);
  const only = a.n == null || a.n === '' ? null : Number(a.n);
  const results = [], skipped = [];
  for (const h of holdsOf(t)) {
    if (h.dropped || h.kind !== 'machine' || (only != null && h.n !== only)) continue;
    let isDir = false; try { isDir = fs.statSync(h.dir).isDirectory(); } catch {}
    if (!isDir) { skipped.push({ n: h.n, why: `no ${h.dir} on ${JOURNAL_NODE}` }); continue; }
    const r = spawnSync('/bin/sh', ['-c', h.check], { cwd: h.dir, timeout: timeoutS * 1000, killSignal: 'SIGKILL', stdio: 'ignore' });
    // exit 75 (EX_TEMPFAIL): the check cannot measure now (the evidence it reads is being rewritten,
    // e.g. a build run in progress) — no verdict, the hold keeps its last result. A failure read off
    // half-written evidence used to flip holds red for the length of every run, then back.
    if (r.status === HOLD_NOT_NOW) { skipped.push({ n: h.n, why: 'the check cannot measure now (exit 75), last result kept' }); continue; }
    results.push({ n: h.n, ok: r.status === 0, ...(r.error && r.error.code === 'ETIMEDOUT' ? { timedOut: true } : {}) });
  }
  if (a.dry) return { project, goal: t.id, results, skipped, flipped: [], dry: true };
  return withLock(TASK_EVENTS, () => {
    const cur = goalTaskOf(a.project).t;
    if (String(cur.id) !== String(t.id)) return { project, goal: cur.id, results: [], skipped, flipped: [], moved: true };
    const { holds, flipped } = applyResults(holdsOf(cur), results, { ts: now(), node: JOURNAL_NODE });
    if (flipped.length) {
      writeHolds(cur, holds, author);
      for (const f of flipped) {
        const h = holds.find(x => x.n === f.n);
        journalAppend({ ts: now(), project, agent: author, kind: 'note',
          text: `hold ${f.n} of the goal #${cur.id} ${f.ok ? 'holds' : 'DOES NOT HOLD'}${f.timedOut ? ` (the check ran over ${timeoutS}s and was killed: a slow check or a queue, not a measured failure)` : ''}${f.was == null ? ' (first run)' : ''}: ${cutTo(h.text, 120)} · ${cutTo(h.check, 80)}` });
      }
    }
    return { project, goal: cur.id, results, skipped, flipped };
  });
}
/** The same for every project that has a goal with a machine hold: one line for a timer. */
export function runHoldsRunAll(a = {}) {
  const out = [];
  for (const [project, g] of goalsOf(loadTasks().tasks)) {
    const t = loadTasks().tasks.find(x => String(x.id) === String(g.goal));
    if (!t || !holdsOf(t).some(h => !h.dropped && h.kind === 'machine')) continue;
    out.push(runHoldsRun({ ...a, project, n: null }));
  }
  return { projects: out };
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

