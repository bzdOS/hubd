/**\n * views-next.mjs — which task is next, and what waits on the owner.\n */
import { firstTaskNamed } from '../tasknames.mjs';
import { prepState } from '../prep.mjs';
import { now, parseTs, slugify } from '../base/env.mjs';
import { projectSlugSet } from './cards-read.mjs';
import { goalsOf, goneRoles, onGoal, ownerRoles, tagList } from './rules-read.mjs';
import { activeClaims, loadClaims } from './claims-store.mjs';
import { journalSinceMs, readLogEntries, taskEventFiles, taskEventNodeOf } from './journal-read.mjs';
import { loadTasks } from './tasks-store.mjs';
import { isReviewHeld, reviewState } from './tasks-review-state.mjs';
import { prepLimits, taskRetros } from './tasks-dossier.mjs';

/* ── The one next thing, and the shape of the day ──
 * hub_brief answers "what is going on" and hub_inbox answers "what needs a decision". Neither
 * answers the question an agent actually opens a session with — "what do I do now" — and a list
 * is not an answer to it: picking is work, and a session that has to pick often picks the easy
 * one. So: exactly one task, and the reason it won, which is also the part a human can argue with.
 *
 * The order is the same one hub_brief sorts by (overdue, then importance, then age) with one
 * addition that matters more than any of them: a task whose dependencies are still open is not
 * eligible, no matter how loud it is. */
/** Tags that mean "frozen by the owner's decision": such a task is not ready work.
 *  Same set the trajectory uses and the fleet-side head sensor honours. */
const HOLD_TAGS = new Set(["hold", "parked", "owner-hold", "owner-blocked", "owner-held"]);
export const isHoldTag = (x) => HOLD_TAGS.has(String(x).toLowerCase().replace(/^#/, ""));
/** Stopped on a question to a person (`waits`, ask.mjs): not ready work until it is answered. */
export const isAsking = (t) => !!t.waits;
/** Paused by its own mark: the record of `hub task hold`, or one of the tags. */
export const isHeldTask = (t) => !!t.hold || (Array.isArray(t.tags) ? t.tags : []).some(isHoldTag);

/* ── A pause reaches the parts ──
 * One record on a goal stops what only that goal needs: a task stands when it is paused itself, or
 * when every open task that waits on it (depends_on) stands. One open task that does not stand and
 * needs it keeps it free. Nothing is written on the parts, so releasing the goal frees them all. A
 * loop nobody paused does not pause itself.
 * -> Map of id (text) to { root, why, by, ts, tag }: the paused task it stands under. */
export function standing(tasks) {
  const open = new Map(tasks.filter(t => t.status === 'open').map(t => [String(t.id), t]));
  const depsOf = (t) => [...new Set((Array.isArray(t.depends_on) ? t.depends_on : []).map(String))].filter(d => d !== String(t.id) && open.has(d));
  const free = new Map();   // id -> how many open tasks that need it do not stand
  for (const t of open.values()) for (const d of depsOf(t)) free.set(d, (free.get(d) || 0) + 1);
  const out = new Map(), queue = [];
  const stand = (id, how) => { out.set(id, how); queue.push(id); };
  for (const [id, t] of open) if (isHeldTask(t)) stand(id, { root: t.id, why: t.hold?.why ?? null, by: t.hold?.by ?? null, ts: t.hold?.ts ?? null,
    tag: t.hold ? null : (t.tags || []).find(isHoldTag) });
  for (let i = 0; i < queue.length; i++) {
    for (const d of depsOf(open.get(queue[i]))) {
      const left = free.get(d) - 1;
      free.set(d, left);
      if (!left && !out.has(d)) stand(d, out.get(queue[i]));
    }
  }
  return out;
}

const pauseReason = (p) => p.why ? `${p.why} (${p.by}, ${String(p.ts).slice(0, 10)})` : `tagged ${p.tag}`;
/** The reason once, with how many stand under it: one row per paused task, the biggest first.
 *  `tasks` are the ones asked about; `still` is standing() over the whole base. */
export function pausedBy(tasks, still) {
  const rows = new Map();
  for (const t of tasks) {
    const p = still.get(String(t.id));
    if (!p) continue;
    const row = rows.get(String(p.root)) || rows.set(String(p.root), { id: p.root, count: 0, why: pauseReason(p) }).get(String(p.root));
    row.count++;
  }
  return [...rows.values()].sort((a, b) => b.count - a.count).map(r => ({ ...r, text: `${r.count} paused by #${r.id}: ${r.why}` }));
}

export function eligibleOpen(tasks, { project, assignee } = {}) {
  const open = tasks.filter(t => t.status === 'open');
  const openIds = new Set(open.map(t => String(t.id)));
  const blocked = (t) => (Array.isArray(t.depends_on) ? t.depends_on : []).map(String).some(d => openIds.has(d));
  // 14.10: a task frozen by the owner is not ready work. Without this the agenda
  // and next listed such a task under AGENT WORK, READY NOW, and the ready count
  // read as available work while the tasks were frozen by decision.
  // The held ones are returned beside the list, so a caller can still show them:
  // dropped from every column, a held task fell off the agenda altogether.
  // A task the projects it touches have not all agreed to is not ready work either (cross-project
  // review): it is returned in `reviewing`, so a caller can show it apart and not as work to take.
  // A task left on a role switched off is nobody's (nobodysWork lists it so), and "ready now" is
  // work somebody can be expected to start: the two read one filter. An owner's button stays one.
  const off = switchedOffHolder(), isOwner = isOwnerTask(new Set(ownerRoles()));
  const nobodyStarts = (t) => !isOwner(t) && off(t);
  // a pause is read over the whole base before any filter: what needs a task may be another project's
  const still = standing(tasks), paused = (t) => still.has(String(t.id));
  let asking = open.filter(t => isAsking(t) && !paused(t));
  const free = open.filter(t => !blocked(t) && !paused(t) && !isReviewHeld(t) && !isAsking(t));
  let list = free.filter(t => !nobodyStarts(t));
  let offHeld = free.filter(nobodyStarts);
  let held = open.filter(t => !blocked(t) && paused(t));
  let reviewing = open.filter(t => !blocked(t) && !paused(t) && isReviewHeld(t));
  let standingHere = open.filter(paused);
  if (project) { const set = projectSlugSet(project); standingHere = standingHere.filter(t => set.has(t.project)); }
  if (assignee) standingHere = standingHere.filter(t => t.assignee === assignee);
  if (project) { const set = projectSlugSet(project); list = list.filter(t => set.has(t.project)); held = held.filter(t => set.has(t.project)); reviewing = reviewing.filter(t => set.has(t.project)); offHeld = offHeld.filter(t => set.has(t.project)); asking = asking.filter(t => set.has(t.project)); }
  if (assignee) { list = list.filter(t => t.assignee === assignee); held = held.filter(t => t.assignee === assignee); reviewing = reviewing.filter(t => t.assignee === assignee); offHeld = offHeld.filter(t => t.assignee === assignee); asking = asking.filter(t => t.assignee === assignee); }
  return { list, held, reviewing, offHeld, asking, blocked: open.filter(blocked), openIds, paused: pausedBy(standingHere, still) };
}

/** Ids of the tasks an agent has started: a live claim on task:<id>. */
export function claimedTaskIds() {
  const out = new Set();
  for (const c of activeClaims(loadClaims().claims)) if (String(c.area || '').startsWith('task:')) out.add(String(c.area).slice(5));
  return out;
}
export const OFF_HOLDER = 'held by a role that is switched off';
/** (task) => is it assigned to a role that is switched off (or retired), with nothing else holding
 *  it: no live claim, no owner hold, no review. A role that merely has not reported stays a holder. */
export function switchedOffHolder({ gone = goneRoles(), claimed = null } = {}) {
  // Claims are read only once a task sits on such a role: a task read does not otherwise need them,
  // and must not fail on a claims file that cannot be read (doctor and every claim verb say so).
  let ids = claimed;
  const claims = () => { try { return claimedTaskIds(); } catch { return new Set(); } };
  return (t) => !!t.assignee && gone.has(slugify(t.assignee)) && !isHeldTask(t) && !isReviewHeld(t) && !(ids ??= claims()).has(String(t.id));
}

/* Work nobody holds. Two signals, both read from the task graph alone:
 *  unowned   — an open high task with no assignee, older than `unownedMin` minutes, not held.
 *              A tag blocker once sat four days without an assignee: every list showed it, none
 *              said that it was nobody's.
 *  deadlocks — an open task that waits (depends_on) on a chain that ends in an open task nobody
 *              holds, or that loops back on itself. The waiting side looked busy, the side it waited
 *              on had no one, and nothing woke anyone for three days.
 * A held task is not nobody's (the owner froze it), nor one an agent has started (a live claim on
 * task:<id>, ids in `claimed`), nor one younger than `unownedMin`: fresh work with no assignee is
 * the pool `hub now --for` hands out, not a stall. Neither ends a chain as a deadlock.
 * Nor is a task that waits, directly or down the chain, on an open task someone holds: that holder
 * carries it, and nobody could start it meanwhile. A chain with no holder anywhere stays listed.
 * A role switched off (`gone`) holds nothing: its task is nobody's, and so is what waits on it,
 * whatever else in the chain is held. `offRoles` counts every open task left on such a role, of any
 * importance, so what the high-only list leaves out is still named.
 * Pure over its inputs; brief, agenda and the head's sensor all read it. */
export function nobodysWork(tasks, { nowMs = Date.now(), unownedMin = 60, project, claimed = new Set(), gone = goneRoles() } = {}) {
  const open = tasks.filter(t => t.status === 'open');
  const byId = new Map(open.map(t => [String(t.id), t]));
  const inProject = (t) => !project || project.has(t.project);
  const ageMin = (t) => { const c = t.created ? parseTs(t.created).getTime() : NaN; return Number.isFinite(c) ? (nowMs - c) / 60000 : null; };
  const deps = (t) => (Array.isArray(t.depends_on) ? t.depends_on : []).map(String).filter(d => byId.has(d));
  const off = switchedOffHolder({ gone, claimed });
  const still = standing(tasks);
  const held = (t) => !off(t) && (!!t.assignee || still.has(String(t.id)) || isReviewHeld(t) || isAsking(t) || claimed.has(String(t.id)));
  // every open task t waits on, down the chain
  const below = (t) => {
    const seen = new Set([String(t.id)]), queue = deps(t), out = [];
    while (queue.length) {
      const id = queue.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(byId.get(id));
      queue.push(...deps(byId.get(id)));
    }
    return out;
  };
  const old = (t) => { const age = ageMin(t); return age != null && age >= unownedMin; };
  const nobodys = (t) => {
    if (held(t) || !old(t)) return false;
    if (off(t)) return true;
    const chain = below(t);
    return chain.some(off) || !chain.some(held);
  };
  // why a listed task is nobody's when it is a switched-off role's doing; null: it just has no one
  const offReason = (t) => {
    if (off(t)) return OFF_HOLDER;
    const d = below(t).find(off);
    return d ? `waits on #${d.id}, ${OFF_HOLDER}` : null;
  };
  const short = (t) => ({ id: t.id, project: t.project, importance: t.importance || 'normal', assignee: t.assignee || null, text: (t.text || '').slice(0, 100) });
  const unowned = open.filter(t => inProject(t) && t.importance === 'high' && nobodys(t))
    .map(t => ({ t, age: ageMin(t) }))
    .sort((x, y) => y.age - x.age)
    .map(x => { const reason = offReason(x.t); return { ...short(x.t), ageHours: Math.floor(x.age / 60), ...(reason ? { reason } : {}) }; });
  const deadlocks = [];
  for (const t of open) {
    // a task left on a switched-off role is listed and counted as such; it waits for no one here
    if (!inProject(t) || off(t) || !deps(t).length) continue;
    // walk every chain out of t; the first dead end or loop is the reason
    const seen = new Set([String(t.id)]), clean = new Set();
    let found = null;
    const walk = (id, chain) => {
      if (found || clean.has(id)) return;
      const d = byId.get(id);
      if (seen.has(id)) { found = { kind: 'cycle', chain: [...chain, id] }; return; }
      // past a task that is nobody's only through what it waits on, so the reason named is the cause
      if (nobodys(d) && (off(d) || !below(d).some(off))) { found = { kind: 'nobody', chain: [...chain, id] }; return; }
      seen.add(id);
      for (const n of deps(d)) walk(n, [...chain, id]);
      seen.delete(id);
      if (!found) clean.add(id);   // explored to the end, nothing there: a second path need not go again
    };
    for (const n of deps(t)) walk(n, [String(t.id)]);
    if (!found) continue;
    const end = found.chain[found.chain.length - 1];
    deadlocks.push({ ...short(t), kind: found.kind, chain: found.chain,
      why: found.kind === 'cycle'
        ? `waits in a loop: ${found.chain.map(x => '#' + x).join(' → ')}`
        : off(byId.get(end))
          ? `waits on #${end}, ${OFF_HOLDER}${found.chain.length > 2 ? ` (via ${found.chain.slice(1, -1).map(x => '#' + x).join(' → ')})` : ''}`
          : `waits on #${end}, which nobody has held for ${Math.floor(ageMin(byId.get(end)) / 60)} h${found.chain.length > 2 ? ` (via ${found.chain.slice(1, -1).map(x => '#' + x).join(' → ')})` : ''}` });
  }
  const byRole = new Map();
  for (const t of open) {
    if (!inProject(t) || !off(t)) continue;
    const role = slugify(t.assignee), row = byRole.get(role) || byRole.set(role, { role, tasks: 0, high: 0 }).get(role);
    row.tasks++;
    if (t.importance === 'high') row.high++;
  }
  const offRoles = [...byRole.values()].sort((x, y) => y.tasks - x.tasks || (x.role < y.role ? -1 : 1));
  return { unowned, deadlocks, offRoles, unownedMin };
}

/* The one "what first" order — due within three days, then importance, then oldest — shared by
 * hub_next, hub_agenda, hub_brief and the kanban. It was written out three times, and a fix to one
 * copy (a task with no `created` sorting unpredictably) had not reached the other two. */
const IMPORTANCE_RANK = { high: 3, med: 2, normal: 1 };
export function byUrgency(today3) {
  return (x, y) => {
    const xu = x.deadline && x.deadline <= today3 ? 1 : 0;
    const yu = y.deadline && y.deadline <= today3 ? 1 : 0;
    if (xu !== yu) return yu - xu;
    const xi = IMPORTANCE_RANK[x.importance] || 1, yi = IMPORTANCE_RANK[y.importance] || 1;
    if (xi !== yi) return yi - xi;
    return String(x.created || '') < String(y.created || '') ? -1 : 1;
  };
}

const urgencyReasons = (t, today, today3) => {
  const reasons = [];
  if (t.deadline && t.deadline < today) reasons.push(`overdue since ${t.deadline}`);
  else if (t.deadline && t.deadline <= today3) reasons.push(`due ${t.deadline}`);
  if (t.importance === 'high') reasons.push('importance high');
  return reasons;
};

/** Tasks `role` stood down from: its newest blocked report is about the task and nothing has happened
 * on the task since. An entry is about the task it names first; one it mentions further on is no
 * news of that one, or a head that lists every open task in its notes would make news of them all.
 * News is an entry of another agent about the task, or a change of the task by anyone else; the
 * role's own later notes are not news. A report older than STOOD_HOURS no longer counts, so a wait
 * that ended without a word is asked about again within the day. One role was handed the same task,
 * waiting on somebody else, some eighteen times in a day, and spent a turn each time on saying so.
 * `tasks` is every task, so that the first name is found whichever task it is. Returns a Set of ids. */
const STOOD_HOURS = 24;
export function stoodDownTasks(role, tasks, nowMs = Date.now()) {
  const byId = new Map(tasks.map(t => [String(t.id), t]));
  const since = nowMs - STOOD_HOURS * 3600000;
  const said = new Map(), settled = new Set();  // task id -> ts of the role's report; ids with news after it
  for (const e of journalSinceMs(since)) {      // newest first
    if (e.agent === role && e.kind !== 'blocked') continue;
    const hit = firstTaskNamed(e.text, byId);
    if (!hit || said.has(hit.id)) continue;
    if (e.agent !== role) settled.add(hit.id);
    else if (!settled.has(hit.id)) said.set(hit.id, String(e.ts));
  }
  if (said.size) {
    for (const { e } of readLogEntries(taskEventFiles(), taskEventNodeOf, since)) {
      const at = said.get(String(e.id));
      if (at && e.ev === 'set' && e.by !== role && String(e.ts) > at) said.delete(String(e.id));
    }
  }
  return new Set(said.keys());
}

/* `for`: the first ready task, in the urgency order, that this role may take. A worker that asked
 * only for its own tasks and then looked at the one top task of the project gave up whenever that
 * top task was someone else's, while unassigned work sat further down the same list. The role's
 * own task comes first; then a task with no assignee that no other agent has started (a live claim
 * on task:<id>). The owner's tasks and tasks assigned to another role are never handed out.
 * skipTags is a ban on every task, the role's own included: an epic or a held task assigned to a
 * worker is a mistake in the hand-out, the worker must not sit on it, and why names each own task
 * kept back so the mistake is seen. onlyTags narrows the unassigned work only: a task assigned to
 * the role was assigned on purpose. `stood` holds the ids the role reported blocked with no news
 * since (stoodDownTasks): they are passed over, assigned or not. Each ready task is counted under exactly one reason it was
 * passed over, so ready = eligible + the skipped counts.
 *
 * A pure function: the ready tasks, the live claims, the owner roles and the dates come in, the
 * choice goes out. No file, no clock, so the same inputs give the same task on every node, and
 * the cases are checked as a table (tests/logic/tasks.mjs). */
export function pickForRole({ ready = [], claims = [], owners = [], role, onlyTags, skipTags, stood = new Set(), today, today3, goalOf = () => null, prepared = new Set() }) {
  role = String(role);
  const only = tagList(onlyTags), skip = tagList(skipTags);
  const isOwner = isOwnerTask(owners instanceof Set ? owners : new Set(owners));
  const startedBy = new Map();   // task id -> an agent other than the role holding task:<id>
  for (const c of claims) {
    const area = String(c.area || '');
    if (c.agent !== role && area.startsWith('task:')) startedBy.set(area.slice(5), c.agent);
  }
  const skipped = { assigned: 0, claimed: 0, tags: 0, owner: 0, stood: 0 };
  const skippedOwn = [];   // the role's own tasks a skipTags tag kept back: { id, tag }
  const mine = [], free = [];
  for (const t of [...ready].sort(byUrgency(today3))) {
    const tags = tagList(t.tags);
    const banned = tags.find(x => skip.includes(x));
    if (isOwner(t)) skipped.owner++;
    else if (t.assignee && t.assignee !== role) skipped.assigned++;
    else if (t.assignee === role && banned) { skipped.tags++; skippedOwn.push({ id: t.id, tag: banned }); }
    else if (startedBy.has(String(t.id))) skipped.claimed++;
    else if (stood.has(String(t.id))) skipped.stood++;
    else if (t.assignee === role) mine.push(t);
    else if (banned || (only.length && !tags.some(x => only.includes(x)))) skipped.tags++;
    else free.push(t);
  }
  // the goal's work first, the role's own before the free within it, then the rest as before
  const g = (t) => (goalOf(t) ? 1 : 0);
  /* Prepared work first, among tasks equally urgent: a task a strong role has gone over costs a
   * worker fewer turns than one it has to read cold. Urgency still rules: an unprepared task due
   * tomorrow, or of higher importance, is not passed over for a prepared one that can wait. The
   * sort is stable, so within a tier the older task still comes first. */
  const isPrep = (t) => (prepared.has(String(t.id)) ? 1 : 0);
  const tier = (t) => (t.deadline && t.deadline <= today3 ? 10 : 0) + (IMPORTANCE_RANK[t.importance] || 1);
  const pf = (l) => [...l].sort((x, y) => (tier(y) - tier(x)) || (isPrep(y) - isPrep(x)));
  const take = [...pf(mine.filter(g)), ...pf(free.filter(g)), ...pf(mine.filter(t => !g(t))), ...pf(free.filter(t => !g(t)))];
  const base = { eligible: take.length, ready: ready.length, skipped, skippedOwn, unprepared: take.filter(t => !isPrep(t)).length };
  const NAMED = 5;
  const keptBack = !skippedOwn.length ? '' : '; skipped own: ' + skippedOwn.slice(0, NAMED).map(x => `${x.id} (${x.tag})`).join(', ') +
    (skippedOwn.length > NAMED ? `, +${skippedOwn.length - NAMED} more` : '');
  if (!take.length) {
    return { task: null, ...base,
      why: `nothing for ${role}: ${ready.length} ready, ${skipped.assigned} assigned to others, ${skipped.claimed} claimed by others, ` +
        `${skipped.tags} off the tags, ${skipped.owner} the owner's` +
        (skipped.stood ? `, ${skipped.stood} it reported blocked, no news since` : '') + keptBack };
  }
  const t = take[0];
  let pick = `assigned to ${role}`;
  if (t.assignee !== role) {
    const hit = only.length ? tagList(t.tags).find(x => only.includes(x)) : null;
    pick = 'unassigned' + (hit ? `, tag ${hit}` : '');
  }
  return { task: t, prepared: !!isPrep(t), why: [...(goalOf(t) ? [`on the way to the goal #${goalOf(t)}`] : []), pick, ...(isPrep(t) ? ['prepared'] : []), ...urgencyReasons(t, today, today3)].join(' · ') + keptBack,
    runnerUp: take[1] ? { id: take[1].id, text: (take[1].text || '').slice(0, 80) } : null, ...base };
}

/** A question to a person as the lists show it. */
export const askRow = (t) => ({ id: t.id, project: t.project, question: t.waits.what, by: t.waits.by, since: t.waits.ts });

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
  const goals = goalsOf(loadTasks().tasks);
  const goalOf = onGoal(goals);
  const urgent = byUrgency(today3);
  const sorted = [...list].sort((x, y) => (goalOf(y) ? 1 : 0) - (goalOf(x) ? 1 : 0) || urgent(x, y));
  const t = sorted[0];
  const reasons = urgencyReasons(t, today, today3);
  if (goalOf(t)) reasons.unshift(`on the way to the goal #${goalOf(t)}`);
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
/* A task is the owner's either because it says so (owner_kind) or because it is assigned to a role
 * the instance already DECLARED as a human owner. Most real tasks carry no owner_kind, so without
 * the second test every owner decision lands in the "agent work, ready now" column — a list whose
 * whole purpose is that its reader can start everything in it. */
export const isOwnerTask = (owners) => (t) => t.owner_kind === 'human' || (t.assignee && owners.has(t.assignee));

/* ── The buttons that are actually rotting ──
 *
 * The spec that asked for this was aimed at the owner QUEUE: items sent to a human, waiting weeks.
 * Measured on the hub it was written for, that queue was empty — read to the byte, offsets equal to
 * file size. What had actually rotted was on the other surface entirely: 31 of 143 open tasks
 * belonged to the owner, the oldest 80 days old, three of them past deadlines that fell 15 days
 * ago. The queue was read; the decisions were never made.
 *
 * The two are not the same thing and are reported apart (see ownerQueueItems in queue.mjs for the
 * other one). A queue item is a package somebody addressed and is waiting on. An owner-assigned
 * task is a decision sitting on the board that nobody else is permitted to move — invisible in
 * every "what can I start" list precisely because the answer there is "not this".
 *
 * Age is measured from `created`, and a task without a stamp is counted but reported as unknown
 * rather than as new: guessing zero would make the oldest backlog look like the freshest.
 *
 * Pure over the task list — no I/O, so it costs nothing to carry on a call that already loaded it. */
export function ownerWaiting(tasks, { today = new Date().toISOString().slice(0, 10), limit = 10 } = {}) {
  const owners = new Set(ownerRoles());
  const isOwner = isOwnerTask(owners);
  const ageOf = (t) => {
    const ms = t.created ? parseTs(t.created).getTime() : NaN;
    return Number.isFinite(ms) ? Math.max(0, Math.floor((Date.now() - ms) / 86400000)) : null;
  };
  const rows = (tasks || []).filter(t => t.status === 'open' && isOwner(t)).map(t => ({
    id: t.id, project: t.project || null, assignee: t.assignee || null,
    deadline: t.deadline || null,
    overdueDays: t.deadline && t.deadline < today
      ? Math.floor((parseTs(today).getTime() - parseTs(t.deadline).getTime()) / 86400000) : null,
    ageDays: ageOf(t), text: String(t.text || '').slice(0, 100),
  })).sort((x, y) => (y.ageDays ?? -1) - (x.ageDays ?? -1));
  const aged = rows.filter(r => r.ageDays != null);
  return {
    count: rows.length,
    oldestDays: aged.length ? aged[0].ageDays : null,
    unknownAge: rows.length - aged.length,
    overdue: rows.filter(r => r.overdueDays != null).length,
    items: limit > 0 ? rows.slice(0, limit) : rows,
  };
}

export function runAgenda(a = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const today3 = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const { list, held, blocked, reviewing, offHeld, asking, paused } = eligibleOpen(loadTasks().tasks, a);
  const sorted = [...list].sort(byUrgency(today3));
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
    agentReady: sorted.filter(t => !isOwner(t)).map(short),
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
