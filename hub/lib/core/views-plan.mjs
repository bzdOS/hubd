/**
 * views-plan.mjs — hub plan, hub agenda, hub now: what goes first and who is at it. The three read one
 * order and one place of a task (plan.mjs); this module only fetches and lays out.
 */
import { now, slugify } from '../base/env.mjs';
import { loopsIn, placeReady, planOrder, waysToGoals } from '../plan.mjs';
import { prepState } from '../prep.mjs';
import { projectSlugSet } from './cards-read.mjs';
import { activeClaims, loadClaims } from './claims-store.mjs';
import { goalClosure, goalsOf, onGoal, ownerRoles, projectGoal } from './rules-read.mjs';
import { prepLimits, taskRetros } from './tasks-dossier.mjs';
import { isReviewHeld, reviewState } from './tasks-review-state.mjs';
import { loadTasks } from './tasks-store.mjs';
import { OFF_HOLDER, askRow, byUrgency, claimedTaskIds, eligibleOpen, isAsking, isOwnerTask, nobodysWork, pausedBy, pickForRole, standing, stoodDownTasks, switchedOffHolder, taskClaims, urgencyReasons } from './views-next.mjs';

/** The plan of the whole hub as every list shows it: `order` to sort ready tasks by, and `row(task)`,
 *  what a list says of a ready task beside its text: state, by, role, ahead, goal, steps. */
function planOf(tasks) {
  const nowMs = Date.now(), day = (n) => new Date(nowMs + n * 86400000).toISOString().slice(0, 10);
  const ways = waysToGoals(tasks, goalsOf(tasks));
  const order = planOrder({ ways, today: day(0), today3: day(3) });
  const isOwner = isOwnerTask(new Set(ownerRoles()));
  let claims;   // a claims file that cannot be read is doctor's to report; the plan goes on without it
  try { claims = taskClaims(); } catch { claims = new Map(); }
  const places = placeReady(eligibleOpen(tasks).list.filter(t => !isOwner(t)), { claims, order });
  return { order, row: (t) => ({ ...places.get(String(t.id)), ...ways.get(String(t.id)) }) };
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
  const plan = planOf(all);
  const ready = startable.filter(t => !off(t) && !isAsking(t)).sort(plan.order);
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

  const readyRows = ready.map(t => ({ ...short(t), assignee: t.assignee || null, ...plan.row(t) }));
  const inState = (s) => readyRows.filter(t => t.state === s).length;
  return {
    project: proj,
    counts: { open: open.length, ready: ready.length, doing: inState('doing'), queued: inState('queued'), free: inState('free'), held: held.length, awaitingReview: awaitingReview.length, blocked: blocked.length,
              ownerOnly: ownerOnly.length, cyclic: cyclic.length, depth: layers.length,
              criticalMinutes: Math.round(max) },
    ready: readyRows,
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
    ...(cyclic.length ? { loops: loopsIn(all, cyclic) } : {}),
    weighting: _timed
      ? `measured minutes: median of tasks closed within 7 days in ${_timed} project(s); fallback 1 unit`
      : 'task-count (no project has 3+ closed tasks with timestamps yet)',
    generated: now(),
  };
}

export function runNext(a = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const today3 = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  if (a.for != null && a.for !== '') {
    if (a.assignee) throw new Error('for and assignee ask different questions: for <role> already takes the role\'s own tasks first');
    const db = loadTasks();
    const { list, blocked, paused } = eligibleOpen(db.tasks, { project: a.project });
    const lim = prepLimits();
    const prepared = new Set(list.filter(t => t.prep && prepState(t, taskRetros(db, t.id), lim).state === 'fresh').map(t => String(t.id)));
    const r = pickForRole({ ready: list, prepared, claims: activeClaims(loadClaims().claims), owners: ownerRoles(),
      role: a.for, onlyTags: a.onlyTags, skipTags: a.skipTags, stood: stoodDownTasks(String(a.for), loadTasks().tasks), today, today3, goalOf: onGoal(goalsOf(loadTasks().tasks)) });
    if (!r.task && blocked.length) r.why += `; ${blocked.length} blocked`;
    return { ...r, blockedCount: blocked.length, ...(paused.length ? { paused } : {}) };
  }
  const { list, blocked, reviewing, offHeld, asking, paused } = eligibleOpen(loadTasks().tasks, a);
  const pausedNote = { ...(paused.length ? { paused } : {}), ...(asking.length ? { asking: asking.map(askRow) } : {}) };
  if (!list.length) {
    return { task: null, ...pausedNote, why: asking.length ? `nothing is ready: ${asking.length} open task(s) here wait for a person's answer (#${asking[0].id}: ${asking[0].waits.what})`
      : paused.length && !offHeld.length && !reviewing.length
      ? `nothing is ready: ${paused.map(p => p.text).join('; ')}`
      : blocked.length
      ? `nothing is ready: all ${blocked.length} open task(s) here wait on something still open (hub plan shows the chain)`
      : offHeld.length ? `nothing is ready: ${offHeld.length} open task(s) here are ${OFF_HOLDER} (hub agenda lists them)`
      : reviewing.length ? `nothing is ready: ${reviewing.length} open task(s) here wait for another project's review (hub agenda lists them)` : 'nothing open here',
      blockedCount: blocked.length, ...(reviewing.length ? { reviewingCount: reviewing.length } : {}) };
  }
  const plan = planOf(loadTasks().tasks);
  const sorted = [...list].sort(plan.order);
  const t = sorted[0], { goal } = plan.row(t);
  const reasons = urgencyReasons(t, today, today3);
  if (goal) reasons.unshift(`on the way to the goal #${goal}`);
  if (!reasons.length) reasons.push('oldest of the equally urgent');
  if (t.owner_kind === 'human' || (t.assignee && new Set(ownerRoles()).has(t.assignee)))
    reasons.push('NOTE: this one is the owner\'s to press, not an agent\'s — prepare it, do not decide it');
  return {
    task: t,
    why: reasons.join(' · '),
    runnerUp: sorted[1] ? { id: sorted[1].id, text: (sorted[1].text || '').slice(0, 80) } : null,
    eligible: list.length, blockedCount: blocked.length, ...pausedNote,
  };
}

/* The day split by WHO CAN ACT, which is the split that decides whether anything moves: agent
 * work, the owner's buttons, and what is waiting on something else. A single mixed list hides
 * the fact that half of it cannot be started by the reader holding it. */
export function runAgenda(a = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const today3 = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const { list, held, blocked, reviewing, offHeld, asking, paused } = eligibleOpen(loadTasks().tasks, a);
  const plan = planOf(loadTasks().tasks);
  const sorted = [...list].sort(plan.order);
  // a date does not stop running because the role holding the task was switched off
  const dated = [...list, ...offHeld].sort(byUrgency(today3));
  const short = (t) => ({ id: t.id, project: t.project, importance: t.importance, deadline: t.deadline || null,
    assignee: t.assignee || null, text: (t.text || '').slice(0, 100),
    overdue: !!(t.deadline && t.deadline < today) });
  const isOwner = isOwnerTask(new Set(ownerRoles()));
  const nobody = nobodysWork(loadTasks().tasks, { project: a.project ? projectSlugSet(a.project) : undefined, claimed: claimedTaskIds() });
  return {
    unowned: nobody.unowned, deadlocks: nobody.deadlocks, offRoles: nobody.offRoles,
    overdue: dated.filter(t => t.deadline && t.deadline < today).map(short),
    dueSoon: dated.filter(t => t.deadline && t.deadline >= today && t.deadline <= today3).map(short),
    agentReady: sorted.filter(t => !isOwner(t)).map(t => ({ ...short(t), ...plan.row(t) })),
    ownerButtons: sorted.filter(isOwner).map(short),
    held: held.map(short),
    ...(paused.length ? { paused } : {}),
    ...(asking.length ? { asking: asking.map(askRow) } : {}),
    // waiting for the projects they touch to rule: not ready work, and not the owner's hold either
    awaitingReview: reviewing.map(t => ({ ...short(t), waitingOn: (reviewState(t) || { waiting: [] }).waiting })),
    blocked: blocked.map(t => ({ ...short(t), waitingOn: (t.depends_on || []).map(String) })),
    counts: { eligible: list.length, held: held.length, awaitingReview: reviewing.length, blocked: blocked.length,
      agentReady: sorted.filter(t => !isOwner(t)).length, ownerButtons: sorted.filter(isOwner).length,
      unowned: nobody.unowned.length, deadlocks: nobody.deadlocks.length },
    generated: now(),
  };
}
