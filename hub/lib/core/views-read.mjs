/**
 * views-read.mjs — what the hub answers when asked: status, search, inbox, trajectory, board columns.
 */
import fs from 'node:fs';
import path from 'node:path';
import { deliveries, DELIVERY, MAIL_LIMIT } from '../mail.mjs';
import { PROJ, now, parseTs, slugify } from '../base/env.mjs';
import { digestOf, readDir, readText } from '../base/fs.mjs';
import { RESERVED_CARDS, canonProject, namespaceHint, projectSlugSet, readCard } from './cards-read.mjs';
import { filterPersonalSlugs, isPersonalProject, personalHere } from '../base/personal.mjs';
import { HUB } from '../base/env.mjs';
import { goalClosure, ownerRoles, projectGoal } from './rules-read.mjs';
import { activeClaims, loadClaims } from './claims-store.mjs';
import { digestLag, journalEntries, journalSince, journalTail, lastJournalByProject } from './journal-read.mjs';
import { loadTasks } from './tasks-store.mjs';
import { isReviewHeld, reviewState } from './tasks-review-state.mjs';
import { askRow, byUrgency, isAsking, isOwnerTask, pausedBy, standing, switchedOffHolder } from './views-next.mjs';

export function runStatus(a = {}) {
  const staleDays = a.staleDays ?? 7;
  const lastJournal = lastJournalByProject();
  const db = loadTasks();
  const files = readDir(PROJ).filter(f => f.endsWith('.md') && !RESERVED_CARDS.has(f.replace(/\.md$/, '')));
  const projects = files.map(f => {
    const slug = f.replace('.md', '');
    if (isPersonalProject(HUB, slug) && !personalHere(HUB)) return null;
    const c = readText(path.join(PROJ, f)) ?? '';
    const digest = (digestOf(c) || '').slice(0, 300);
    // hub_card_set cards write `- set:`, not `- synced:` — they used to show '?' here
    // (and never count as stale in runBrief). Either timestamp is a last touch.
    const synced = (c.match(/- (?:synced|set): ([^\n]+)/) || [])[1] || '?';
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
  }).filter(Boolean);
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
  const cards = readDir(PROJ).filter(f => f.endsWith('.md'));
  for (const f of cards) {
    const slug = f.replace(/\.md$/, '');
    if (isPersonalProject(HUB, slug) && !personalHere(HUB)) continue;
    const c = readText(path.join(PROJ, f)) ?? '';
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
  // a dependency on a task of another project waits as one of this project's does
  const openIds = new Set(all.filter(t => t.status === 'open').map(t => String(t.id)));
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
  const ownerOnlyIds = new Set(all.filter(t => t.status === 'open' && isOwnerOnly(t)).map(t => String(t.id)));
  // deps that are THEMSELVES still open (i.e. actually blocking); a done/absent dep is satisfied.
  const openDeps = (t) => (Array.isArray(t.depends_on) ? t.depends_on.map(String) : [])
    .filter(d => openIds.has(d) && !ownerOnlyIds.has(d));

  // A paused task, and a part only paused tasks need, is NOT ready: a formal ready count otherwise
  // reads as available work while the tasks are frozen by the owner's decision.
  const still = standing(all), isHeld = (t) => still.has(String(t.id));
  // Nor is one whose external review is still out: it waits like a frozen root, and is
  // listed apart (awaitingReview) so the count of ready work is not padded with it.
  const reviewIds = new Set(open.filter(t => !isHeld(t) && isReviewHeld(t)).map(t => String(t.id)));
  const awaitingReview = open.filter(t => reviewIds.has(String(t.id)));
  const heldIds = new Set([...open.filter(isHeld).map(t => String(t.id)), ...reviewIds]);
  const held = open.filter(isHeld);
  const graphable = open.filter(t => !isHeld(t) && !reviewIds.has(String(t.id)) && !isOwnerOnly(t));
  const startable = graphable.filter(t => openDeps(t).length === 0);
  const off = switchedOffHolder();   // the same filter as agenda's ready list (eligibleOpen)
  // a question to a person stops its task, not the graph: it keeps its place on the way to the goal
  const asking = open.filter(t => isAsking(t) && !isHeld(t));
  const ready = startable.filter(t => !off(t) && !isAsking(t));
  const offHeld = startable.filter(t => off(t) && !isAsking(t));
  const blocked = graphable.filter(t => openDeps(t).length > 0)
    .map(t => ({ ...short(t), waitingOn: openDeps(t) }));

  // Kahn layers: layer 0 = ready now; layer k unlocks once all lower layers done.
  const inGraph = new Set(graphable.map(t => String(t.id)));
  // what a task waits on outside this graph (held, another project's) is a frozen root of it
  const frozen = new Set([...heldIds, ...graphable.flatMap(openDeps).filter(d => !inGraph.has(d))]);
  const layers = []; const placed = new Set(frozen);
  let frontier = graphable.filter(t => !placed.has(String(t.id)) && openDeps(t).every(d => placed.has(d))).map(t => String(t.id));
  while (frontier.length) {
    layers.push(frontier); frontier.forEach(id => placed.add(id));
    frontier = graphable.filter(t => !placed.has(String(t.id)) && openDeps(t).every(d => placed.has(d)))
      .map(t => String(t.id));
  }
  const cyclic = graphable.filter(t => !placed.has(String(t.id))
    && !openDeps(t).some(d => frozen.has(d))).map(t => String(t.id)); // unplaceable = in/behind a cycle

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
    const onWay = (l) => l.filter(t => closure.has(String(t.id))).map(t => t.id);
    const offOnWay = onWay(offHeld);
    goal = { id: gid, open: closure.size, done: byId.get(String(gid))?.status === 'done',
      ready: onWay(ready), path: pathTo, ...(offOnWay.length ? { off: offOnWay } : {}),
      ...(onWay(asking).length ? { asking: onWay(asking) } : {}) };
  }

  return {
    project: proj,
    counts: { open: open.length, ready: ready.length, held: held.length, awaitingReview: awaitingReview.length, blocked: blocked.length,
              ownerOnly: ownerOnly.length, cyclic: cyclic.length, depth: layers.length,
              criticalMinutes: Math.round(max) },
    ready: ready.map(short),
    ...(offHeld.length ? { offHeld: offHeld.map(short) } : {}),
    held: held.map(short),
    ...(held.length ? { paused: pausedBy(held, still) } : {}),
    ...(asking.length ? { asking: asking.map(askRow) } : {}),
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
      // where it stands on the way to the trunk, and a stop on the owner (tasks-stage.mjs)
      ...(t.stage ? { stage: t.stage } : {}), ...(t.branch ? { branch: t.branch } : {}), ...(t.waits ? { waits: t.waits } : {}),
      // waiting for the projects it touches to rule (external review): not work to take yet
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
