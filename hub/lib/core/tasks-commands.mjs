/**\n * tasks-commands.mjs — the task commands that add, list, read, prepare and review, and record an attempt.\n */
import { signTaskEvent } from '../keys.mjs';
import { checkPrep, prepState, prepQueue, prepEffect, textMark } from '../prep.mjs';
import { looksLikeDefect } from '../defect.mjs';
import { HUB, JOURNAL_NODE, TASK_EVENTS, TASK_ID_PREFIX, now, oneLine, slugify } from '../base/env.mjs';
import { assertPersonalAllowed } from '../base/personal.mjs';
import { assertNoLeak, assertProse, requireAuthor } from '../base/guard.mjs';
import { withLock } from '../base/fs.mjs';
import { canonProject, projectSlugSet } from './cards-read.mjs';
import { isOwnerRole, lawRuler, ownerRoles, projectHeadFor, refuseOffRole, roleRegistry, sameAuthor, tagList } from './rules-read.mjs';
import { appendTaskEvent } from './journal-read.mjs';
import { journalAppend } from './journal-write.mjs';

/** Mark that this task's dependencies were reviewed (hub task linked). A text change makes it stale. */
export function runTaskLinked(a = {}) {
  if (a.id == null || a.id === '') throw new Error('id required: the task id as hub_task_get reports it');
  const author = requireAuthor(a.by, 'by');
  return withLock(TASK_EVENTS, () => {
    const db = loadTasks();
    const t = db.tasks.find(x => String(x.id) === String(a.id));
    if (!t) throw new Error('no task #' + a.id);
    if (t.status !== 'open') throw new Error(`task #${t.id} is ${t.status}: only an open task needs its links reviewed`);
    const links = { by: author, ts: now(), mark: textMark(t.text) };
    const was = t.links && typeof t.links === 'object' ? t.links : null;
    const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
    appendTaskEvent(signTaskEvent({ ts: stampAfter(t), node: origin.node, ev: 'set', id: origin.id, keyed: 'origin', patch: { links } }, author));
    rebuildTaskCache();
    journalAppend({ ts: now(), project: t.project, agent: author, kind: 'task', text: `~ task #${t.id} links reviewed` + (was && was.by ? `, was ${was.by} ${was.ts || ''}` : '') });
    return { ok: true, id: t.id, project: t.project, links, was };
  });
}

import {
  ATTEMPTS_NOTE, ATTEMPT_OUTCOMES, ATTEMPT_TEXTS, ATTEMPT_TEXT_MAX, REVIEW_CHECKS, REVIEW_VERDICTS, attemptStanding, cutText, loadTasks, nextLocalSeq,
  rebuildTaskCache, stampAfter,
} from './tasks-store.mjs';
import {
  TRIVIAL_ACCEPT, acceptBashOnly, acceptBashOnlyWhy, acceptMuteTail, acceptMuteWhy, checkAccept, dependsOnGuard, linkHints, normalizeCat,
  pauseWarning, requireTaskText, resolveDeadline,
} from './tasks-fields.mjs';
import { REVIEW_TEXT_MAX, cutTo, reviewHash, reviewRecordFor, reviewRulers, reviewState, reviewView, reviewWaitLines } from './tasks-review-state.mjs';
import { lastMoved, prepLimits, taskDossier, taskRetros, tsAgo } from './tasks-dossier.mjs';
import { OFF_HOLDER, eligibleOpen, isHeldTask, isOwnerTask, standing, switchedOffHolder } from './views-next.mjs';

/** `hub task review <id> agree|object "<text>" --worker <role> --by <head>`: one project's ruling. */
export function runTaskReview(a = {}) {
  const by = requireAuthor(a.by, 'by');
  const id = String(a.id ?? a.task ?? '').replace(/^#/, '').trim();
  if (!id) throw new Error('id required: the task under review, as hub_task_list reports it');
  const verdict = String(a.verdict || '').trim().toLowerCase();
  if (verdict !== 'agree' && verdict !== 'object') throw new Error('verdict must be agree or object (hub task review <id> agree|object "<text>")');
  const text = String(a.text ?? '').trim();
  if (!text) throw new Error(`text required for ${verdict}: what the analysis of your own code showed — what exists, where (file and lines), whether the task duplicates or contradicts it, the options. A ruling with no reasons releases nothing and teaches nobody.`);
  if (text.length > REVIEW_TEXT_MAX) throw new Error(`text: ${text.length} characters, over ${REVIEW_TEXT_MAX} — the long story goes in a report or on the project card, the ruling says what it rests on`);
  assertProse(text, 'review text');
  return withLock(TASK_EVENTS, () => {
    const db = loadTasks();
    const t = db.tasks.find(x => String(x.id) === id);
    if (!t) throw new Error('no task #' + id);
    const st = reviewState(t);
    if (!st) throw new Error(`#${t.id} has no external review: it is not adjacent to another project (hub task get ${t.id} shows what the hub read from it)`);
    if (t.status === 'done') throw new Error(`#${t.id} is closed: nothing is left to review`);
    const reg = roleRegistry();
    const owner = isOwnerRole(by);
    const me = reg.get(slugify(by)) || [...reg.values()].find(r => sameAuthor(by, r.role));
    let project;
    if (owner) {
      if (!a.project) throw new Error(`--project required: an owner role rules for a named project (${st.need.join(', ')})`);
      project = canonProject(a.project);
    } else {
      if (!me) throw new Error(`${by} is no role on record: only a head of a project under review rules (${st.need.join(', ')}), or an owner role`);
      if (me.rank === 'fleet') throw new Error(`${by} is a fleet-rank role: it does not rule in place of a project's head, whose code the ruling is about. The head of ${st.need.filter(p => st.projects[p].status !== 'agree').join(' / ')} rules.`);
      if (me.rank !== 'head') throw new Error(`${by} is a ${me.rank}, not a head: a worker gives its head the analysis, the head rules (--by <head> --worker ${by})`);
      if (me.status === 'off') throw new Error(`${by} is switched off: it rules nothing`);
      project = canonProject(me.project);
      if (a.project && canonProject(a.project) !== project) throw new Error(`${by} is a head of ${project}: it rules for ${project}, not ${canonProject(a.project)}`);
    }
    if (!st.need.includes(project)) throw new Error(`${project} is not among the projects of this review (${st.need.join(', ')})`);
    const rul = reviewRulers(project, reg);
    let worker = null, workerless = false;
    if (a.worker != null && String(a.worker).trim()) {
      const w = rul.workers.find(x => sameAuthor(String(a.worker).trim(), x));
      const other = reg.get(slugify(a.worker));
      if (!w) throw new Error(other && other.rank === 'worker' && other.status !== 'off' && canonProject(other.project) !== project
        ? `--worker ${a.worker} belongs to ${canonProject(other.project)}, not ${project}: the analysis is of ${project}'s own code, so it is a worker of ${project}'s (${rul.workers.join(', ') || 'none live'})`
        : `--worker ${a.worker} is not a live worker of ${project}${rul.workers.length ? ` (${rul.workers.join(', ')})` : ' — it has none, and then the head rules alone: leave --worker out'}`);
      if (sameAuthor(w, by)) throw new Error('--worker is someone other than the ruling head');
      worker = w;
    } else if (rul.workers.length && !owner) {
      throw new Error(`--worker required: the worker of ${project} (${rul.workers.join(', ')}) whose analysis of ${project}'s own code this ruling rests on. Give it the order first: what exists here, file and lines, whether the task duplicates or contradicts it, the options.`);
    } else if (!rul.workers.length) workerless = true;
    const rec = { kind: 'verdict', project, verdict, text, hash: st.hash, worker, ...(workerless ? { workerless: true } : {}), ...(owner ? { owner: true } : {}) };
    const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
    appendTaskEvent(signTaskEvent({ ts: now(), node: origin.node, ev: 'review', id: origin.id, keyed: 'origin', r: rec }, by));
    const after = rebuildTaskCache().tasks.find(x => x.id === t.id) || t;
    const now2 = reviewState(after);
    journalAppend({ ts: now(), project: t.project, agent: by, kind: 'task',
      text: `~ task #${t.id} review: ${project} ${verdict}${worker ? ` (analysis by ${worker})` : workerless ? ' (no live worker there)' : ''}${now2 && !now2.held ? ' — released' : ''}` });
    return { ok: true, id: t.id, project, verdict, by, worker, ...(workerless ? { workerless: true, note: `${project} has no live worker: the head ruled alone, and the record says so` } : {}),
      held: !!(now2 && now2.held), waiting: now2 ? now2.waiting : [] };
  });
}

/** What the sensors read: the tasks of external review that concern `project` — waiting for
 *  its ruling, objected to by another project, or forked between two. Raw timestamps; the sensor
 *  owns the clock. Pure over its inputs. */
export function reviewSensorInput(project, { tasks = loadTasks().tasks, reg = roleRegistry() } = {}) {
  const P = canonProject(project);
  const out = { waits: [], objections: [], forks: [] };
  if (!P || !reg.size) return out;
  const roleProject = (who) => {
    const r = who ? (reg.get(slugify(who)) || [...reg.values()].find(x => sameAuthor(who, x.role))) : null;
    return r && r.project ? canonProject(r.project) : null;
  };
  for (const t of tasks) {
    if (t.status !== 'open' || !t.review) continue;
    const st = reviewState(t);
    if (!st || st.exempt) continue;
    const base = { id: t.id, hash: st.hash, taskProject: canonProject(t.project), author: t.by || null, asks: cutTo(String(t.text || '').replace(/\s+/g, ' '), 240) };
    if (st.projects[P] && st.projects[P].status === 'pending' && st.held) {
      out.waits.push({ ...base, at: st.at, project: P, touches: st.touches });
    }
    const objectors = st.need.filter(p => st.projects[p].status === 'object' && p !== P);
    const mine = canonProject(t.project) === P || roleProject(t.by) === P || roleProject(t.assignee) === P;
    if (mine && st.held) for (const p of objectors) {
      const v = st.projects[p].verdict;
      out.objections.push({ ...base, project: p, by: v.by, text: cutTo(v.text, 400), at: v.ts });
    }
    const agrees = st.need.filter(p => st.projects[p].status === 'agree'), objs = st.need.filter(p => st.projects[p].status === 'object');
    if (st.held && agrees.length && objs.length && canonProject(t.project) === P) {
      const last = st.need.map(p => st.projects[p].verdict && st.projects[p].verdict.ts).filter(Boolean).sort().pop();
      out.forks.push({ ...base, agree: agrees, object: objs, since: last });
    }
  }
  return out;
}

/** The task's review after its text or resources moved: the event that restates who must rule.
 *  A verdict on the old text no longer counts by its hash; this says who rules on the new one,
 *  and where the round begins. Null when nothing it records changed. */
export function reviewAfterEdit(before, after, origin, author) {
  if (after.status === 'done') return null;
  const rec = reviewRecordFor(after, before.by);
  const was = before.review && Array.isArray(before.review.need) ? before.review.need : [];
  if (!rec && !was.length) return null;
  const need = rec ? rec.need : [], touches = rec ? rec.touches : {};
  const same = JSON.stringify(need) === JSON.stringify(was) && JSON.stringify(touches) === JSON.stringify((before.review && before.review.touches) || {});
  if (same && reviewHash(after) === reviewHash(before)) return null;
  appendTaskEvent({ ts: now(), node: origin.node, ev: 'review', id: origin.id, keyed: 'origin',
    r: { kind: 'need', need, touches, exempt: rec ? rec.exempt : isOwnerRole(before.by) }, by: author });
  return { need, touches };
}

export function runTaskAdd(a) {
  const author = requireAuthor(a.by, 'by');
  requireTaskText(a.text);
  assertProse(a.text, 'task text');
  return withLock(TASK_EVENTS, () => {
    const db = loadTasks();
    const id = `${TASK_ID_PREFIX}-${nextLocalSeq()}`;
    const norm = normalizeCat(a.cat, a.tags);
    const deps = Array.isArray(a.depends_on) ? a.depends_on : [];
    const guard = dependsOnGuard(db, id, deps);
    const hints = linkHints(db, { id, text: a.text, deps, tags: norm.tags });
    const accept = a.accept != null ? checkAccept(a.accept, a.project, author) : null;
    if (a.assignee) refuseOffRole(a.assignee, 'a task');
    const owner = a.assignee ? null : projectHeadFor(a.project);
    if (owner && owner.warning) hints.push(owner.warning);
    const project = canonProject(a.project);
    assertPersonalAllowed(HUB, project);
    const t = {
      // New work lands on the canonical slug, so an alias never grows a fresh backlog of its own.
      id, project, text: a.text,
      importance: a.importance || 'normal', deadline: resolveDeadline(a.deadline),
      cat: norm.cat, tags: norm.tags, assignee: a.assignee || (owner && owner.head) || null, status: 'open',
      created: now(), by: author,
      depends_on: deps,
      resources: Array.isArray(a.resources) ? a.resources.map(slugify) : [],
      prepared: false,   // said outright: a board tells a task nobody prepared from one older than the field
      ...(accept ? { accept, acceptBy: author } : {}),
    };
    // adjacent to another project: the record rides in the add event, so the task is born held
    const rev = reviewRecordFor({ project: t.project, text: t.text, resources: t.resources }, author);
    if (rev) t.review = rev;
    appendTaskEvent(signTaskEvent({ ts: now(), node: JOURNAL_NODE, ev: 'add', id, t }, author));
    rebuildTaskCache();
    journalAppend({ ts: now(), project: t.project, agent: t.by, kind: 'task', text: '+ task #' + id + ': ' + t.text });
    const out = { ok: true, task: t };
    const warns = [...((guard && guard.warnings) || []), ...hints];
    if (rev) {
      const rv = reviewView(t);
      out.review = rv;
      warns.push(rev.exempt
        ? `#${id} touches ${Object.keys(rev.touches).join(', ')}; filed by an owner role, so it is recorded for their heads and not held.`
        : `#${id} touches ${Object.keys(rev.touches).join(', ')} (${Object.values(rev.touches).flat().join('; ')}) and is HELD: it cannot be started or closed until the heads of ${rev.need.join(', ')} have each ruled. ` +
          reviewWaitLines(t, reviewState(t), roleRegistry()).join('; ') + '.');
    }
    // reads like a bug report and carries no defect tag: the class guard will not hold it (task 396)
    if (looksLikeDefect(t)) warns.push(`#${id} reads like a defect and has no defect tag: a defect closes only with its class fixed (class, sites, refactor code, refactor tests, guard in the ground). ` +
      `If it is one, tag it defect (tags: ["defect"], CLI --tag defect); if not, tag it not-defect and hub lint stops listing it.`);
    const said = isHeldTask(t) ? null : pauseWarning(id, t.text);
    if (said) warns.push(said);
    if (warns.length) out.warnings = warns;
    return out;
  });
}

/** A task on a role switched off says so beside its assignee: nobody will take it up. */
const markOff = (off) => (t) => (off(t) ? { ...t, assigneeOff: OFF_HOLDER } : t);

export function runTaskList(a) {
  const db = loadTasks();
  const st = a.status || 'open';
  let list = db.tasks;
  if (a.project) { const set = projectSlugSet(a.project); list = list.filter(t => set.has(t.project)); }
  if (st !== 'all') list = list.filter(t => t.status === st);
  // Paging is the deliberate alternative to a silent cap: the caller that wants the 269th task
  // can reach it, instead of being told "100 tasks" by a tool that had 322. `total` is always
  // the full matching count, so a page never masquerades as the whole answer.
  const total = list.length;
  const offset = Math.max(0, parseInt(a.offset, 10) || 0);
  const limit = a.limit != null ? Math.max(1, parseInt(a.limit, 10) || 1) : null;
  if (offset || limit != null) list = list.slice(offset, limit != null ? offset + limit : undefined);
  // A task under external review carries its verdicts in full on hub_task_get; the list says only where it stands.
  list = list.map(t => { const st = t.review ? reviewState(t) : null; return st ? { ...t, review: { held: st.held, exempt: st.exempt, waiting: st.waiting } } : t; });
  const still = standing(db.tasks);
  const markPaused = (t) => { const p = still.get(String(t.id)); return p ? { ...t, pausedBy: p.root } : t; };
  return { count: list.length, total, offset, tasks: list.map(markOff(switchedOffHolder())).map(markPaused) };
}

/** Write the prep of one task. The project's head or a fleet role only, as for an accept: the
 *  steps are an order to whoever takes the task. It replaces the prep the task had, and is bound
 *  to the task's text as it stands (a later edit of the text makes it stale). `keep` writes no
 *  steps: it records why the task needs no new prep as it stands (prep.mjs, `kept`). */
export function runTaskPrep(a = {}) {
  if (a.id == null || a.id === '') throw new Error('id required: the task id as hub_task_get reports it');
  const author = requireAuthor(a.by, 'by');
  const lim = prepLimits();
  const keep = oneLine(a.keep);
  if (keep && ['steps', 'files', 'traps', 'check'].some(k => a[k] != null && String(a[k]) !== ''))
    throw new Error('prep: keep says no new prep is written: give it alone, or the steps and the check without it');
  if (keep.length > lim.trapChars) throw new Error(`prep: keep is ${keep.length} characters, ${lim.trapChars} at most: the reason in one line`);
  const shape = keep ? null : checkPrep(a, lim);
  if (keep) assertProse(keep, 'prep keep');
  else for (const [k, v] of [['step', shape.steps], ['trap', shape.traps]]) for (const x of v) assertProse(x, 'prep ' + k);
  return withLock(TASK_EVENTS, () => {
    const db = loadTasks();
    const t = db.tasks.find(x => String(x.id) === String(a.id));
    if (!t) throw new Error('no task #' + a.id);
    if (t.status !== 'open') throw new Error(`task #${t.id} is ${t.status}: a prep is for work still to be done`);
    lawRuler(t.project, author, `the prep of task #${t.id}`);
    const before = prepState(t, taskRetros(db, t.id), lim);
    const write = (prep, said) => {
      const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
      appendTaskEvent(signTaskEvent({ ts: stampAfter(t), node: origin.node, ev: 'set', id: origin.id, keyed: 'origin', patch: { prep, prepared: true } }, author));
      rebuildTaskCache();
      journalAppend({ ts: now(), project: t.project, agent: author, kind: 'task', text: said + (before.state !== 'none' ? `, was ${before.state}` : '') });
      return { ok: true, id: t.id, project: t.project, prep, was: before.state };
    };
    if (keep) return write({ ...t.prep, kept: { why: keep, by: author, ts: now(), mark: textMark(t.text) } },
      `~ task #${t.id} needs no new prep: ${cutTo(keep, 120)}`);
    // the check is an acceptance command in all but who runs it: one that cannot fail shows nothing
    if (TRIVIAL_ACCEPT.test(shape.check)) throw new Error(`prep: check "${shape.check}" cannot fail, so it shows nothing; name the command that fails while the work is not done`);
    const tail = acceptMuteTail(shape.check);
    if (tail) throw new Error(`prep: check: ${acceptMuteWhy(tail)}`);
    const bashOnly = acceptBashOnly(shape.check);
    if (bashOnly) throw new Error(`prep: check: ${acceptBashOnlyWhy(bashOnly)}`);
    const prep = { ...shape, by: author, ts: now(), mark: textMark(t.text), ...(t.prep && t.prep.n ? { n: t.prep.n + 1 } : { n: 1 }) };
    return { ...write(prep, `~ task #${t.id} prepared (${prep.steps.length} step(s), check: ${cutTo(prep.check, 80)})`),
      ...(t.assignee ? {} : { hint: `#${t.id} has no assignee: a worker takes it from the pool (hub now --for <role>), prepared work first.` }) };
  });
}

/** The tasks of a project a strong role should go over (prepQueue), and with `stats` what the
 *  preps bought so far (prepEffect). Read-only. Only work that can be started is listed: a task
 *  that waits, is held, is the owner's, or carries a tag that keeps it from workers has no turn
 *  a prep would save. */
export function runPrep(a = {}) {
  const lim = prepLimits();
  const db = loadTasks();
  const owners = new Set(ownerRoles());
  const isOwner = isOwnerTask(owners);
  const reg = roleRegistry();
  const { list } = eligibleOpen(db.tasks, { project: a.project });
  const startable = list.filter(t => !isOwner(t) && !tagList(t.tags).some(x => lim.skipTags.includes(x)));
  const retrosOf = (id) => taskRetros(db, id);
  const sinceTs = tsAgo(lim.windowDays);
  const q = prepQueue(startable, retrosOf, { lim, sinceTs, isWorker: (who) => !!who && (reg.get(slugify(who)) || {}).rank === 'worker' });
  const limit = a.limit != null ? Math.max(1, parseInt(a.limit, 10) || 1) : 10;
  const out = { project: a.project ? canonProject(a.project) : null, startable: startable.length, counts: q.counts,
    total: q.rows.length, rows: a.full ? q.rows : q.rows.slice(0, limit), windowDays: lim.windowDays, bigTurns: lim.bigTurns,
    how: 'hub_task_get({id, dossier:true}) for the task and what its turns hit; then hub_task_prep({id, steps, files, check, traps, by}) — or hub_task_prep({id, keep, by}) when the task needs no new prep (delivered, waiting, the old steps hold): a decision written only in a report leaves it on this list — or cut a task marked big into parts (hub_task_add, the parts in its depends_on) and prepare the parts.' };
  if (a.stats) {
    const set = a.project ? projectSlugSet(a.project) : null;
    out.effect = prepEffect(db.tasks.filter(t => !set || set.has(t.project)), retrosOf, { sinceTs });
  }
  return out;
}

export function runTaskGet(a) {
  if (a == null || a.id == null || a.id === '') throw new Error('id required: the task id as hub_task_list reports it');
  const db = loadTasks();
  const all = db.tasks;
  const t = all.find(x => String(x.id) === String(a.id));
  if (!t) throw new Error('no task #' + a.id +
    ' — ids are node-scoped ("pine-3") or legacy numbers. Know a keyword instead? hub_search finds the task and the project it lives in.');
  const deps = (Array.isArray(t.depends_on) ? t.depends_on : []).map(String);
  const brief = (x) => ({ id: x.id, project: x.project, status: x.status, text: (x.text || '').slice(0, 80) });
  const attempts = (db.attempts || {})[t.id] || [];
  const off = switchedOffHolder();
  const out = {
    task: markOff(off)(t),
    blockedBy: all.filter(x => deps.includes(String(x.id))).map(brief),
    blocks: all.filter(x => (Array.isArray(x.depends_on) ? x.depends_on : []).map(String).includes(String(t.id))).map(brief),
    ...(attempts.length ? { standing: attemptStanding(attempts), attempts, attemptsNote: ATTEMPTS_NOTE } : {}),
  };
  /* What holds it: each open task it waits on, who has it and when it last moved. For an epic this
   * is the answer to "why is it not done"; for any task it shows a wait on nobody at a glance. */
  const openDeps = all.filter(x => deps.includes(String(x.id)) && x.status === 'open');
  if (openDeps.length) out.holding = openDeps.map(x => ({ ...brief(x), assignee: x.assignee || null, ...(off(x) ? { assigneeOff: OFF_HOLDER } : {}), lastMoved: lastMoved(x, db) }));
  if (t.prep) out.prep = prepState(t, taskRetros(db, t.id), prepLimits());
  if (a.dossier) out.dossier = taskDossier(t, db);
  const review = reviewView(t);
  if (review) out.review = review;
  const paused = standing(all).get(String(t.id));
  if (paused) out.paused = paused;
  return out;
}

function attemptField(a, k, what) {
  const v = a[k];
  if (v == null || v === '') return null;
  const s = assertProse(String(v), what);
  if (s.length > ATTEMPT_TEXT_MAX) throw new Error(`${what} refused: ${s.length} characters, ${ATTEMPT_TEXT_MAX} at most. Put the long log in a file and link it in artifacts with its sha256.`);
  if (a.public) assertNoLeak(s, what);
  return s.trim();
}

export function runAttemptAdd(a) {
  if (a == null || a.task == null || a.task === '') throw new Error('task required: the id of the task you worked on, as hub_task_get reports it');
  const author = requireAuthor(a.by, 'by');
  const outcome = String(a.outcome || '').trim();
  if (!ATTEMPT_OUTCOMES.includes(outcome)) throw new Error(`outcome must be one of ${ATTEMPT_OUTCOMES.join(' | ')} (got "${a.outcome ?? ''}")`);
  return withLock(TASK_EVENTS, () => {
    const db = loadTasks();
    const t = db.tasks.find(x => String(x.id) === String(a.task));
    if (!t) throw new Error('no task #' + a.task + ' — hub_task_list or hub_search finds the id');
    const list = (db.attempts || {})[t.id] || [];
    const allAttempts = new Map(Object.values(db.attempts || {}).flat().map(x => [x.id, x]));
    const sealed = (t.tags || []).includes('commit-only');
    const rec = { outcome, by: author };
    const lens = a.lens == null ? '' : String(a.lens).trim();
    if (outcome !== 'review' && !sealed) {
      if (!lens) throw new Error('lens required: the approach in a few words ("simulated annealing on the dual", "frequency analysis"), so the next agent can tell yours from theirs');
      if (lens.length > 120 || /\n/.test(lens)) throw new Error('lens: one line, 120 characters at most — the long story goes in tried');
      if (a.public) assertNoLeak(lens, 'lens');
      rec.lens = lens;
    }
    if (sealed) {
      if (outcome === 'review') throw new Error(`#${t.id} is commit-only: its claims are checked privately by the setter, not reviewed here`);
      // Not even the lens: the contest's rules forbid method details specific enough to
      // shortcut the problem, and a lens one line long can be exactly that.
      for (const k of ['lens'].concat(ATTEMPT_TEXTS, ['artifacts']))
        if (a[k] != null && String(a[k]).trim() !== '' && !(Array.isArray(a[k]) && !a[k].length))
          throw new Error(`#${t.id} is commit-only (a live contest): ${k} would spoil it. Record the outcome and, for a claim, the commitment (sha256 of salt + solution); the method and the solution go privately to the setter.`);
      if (outcome === 'partial') throw new Error(`#${t.id} is commit-only: record a claim with a commitment, or dead / lead with nothing else`);
    } else {
      for (const k of ATTEMPT_TEXTS) { const v = attemptField(a, k, k); if (v) rec[k] = v; }
      const need = { dead: ['tried', 'why'], lead: ['tried', 'next'], partial: ['tried', 'result'], claim: ['tried', 'result'], review: ['result'] }[outcome];
      const gone = need.filter(k => !rec[k]);
      if (gone.length) throw new Error(`a ${outcome} attempt needs ${need.join(' and ')}: ` + {
        dead: 'what you tried, and why the lens is closed (the real result that killed it)',
        lead: 'what you tried, and the next step whoever picks it up should take',
        partial: 'what you did, and the result as the program printed it',
        claim: 'what you did, and the result as the program printed it',
        review: 'what you ran or read, and what it showed',
      }[outcome] + ` (missing ${gone.join(', ')})`);
    }
    if (a.commitment != null && a.commitment !== '') {
      const c = String(a.commitment).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(c)) throw new Error('commitment: 64 hex digits, the sha256 of a random salt followed by the solution file');
      rec.commitment = c;
    } else if (sealed && outcome === 'claim') throw new Error(`#${t.id} is commit-only: a claim is a commitment (sha256 of salt + solution), nothing else`);
    if (outcome === 'review') {
      const of = String(a.of || '').trim();
      const target = list.find(x => x.id === of);
      if (!target || (target.outcome !== 'claim' && target.outcome !== 'partial'))
        throw new Error(`of required: the id of a claim or partial on #${t.id} (${list.filter(x => x.outcome === 'claim' || x.outcome === 'partial').map(x => x.id).join(', ') || 'none yet'})`);
      if (target.by === author) throw new Error(`${of} is your own ${target.outcome}: a review is someone else's check, and yours would prove nothing`);
      if (list.some(x => x.outcome === 'review' && x.of === of && x.by === author))
        throw new Error(`you already reviewed ${of}: one voice per reviewer, so three passes are three people`);
      const check = String(a.check || '').trim();
      if (!REVIEW_CHECKS.includes(check)) throw new Error(`check must be one of ${REVIEW_CHECKS.join(' | ')}: reproduce = rerun it and get the same output; novelty = it is not already known; criterion = it meets the success rule as written`);
      const verdict = String(a.verdict || '').trim();
      if (!REVIEW_VERDICTS.includes(verdict)) throw new Error('verdict must be pass or fail');
      Object.assign(rec, { of, check, verdict });
    }
    if (a.builds_on != null) {
      const ids = (Array.isArray(a.builds_on) ? a.builds_on : [a.builds_on]).map(x => String(x).trim()).filter(Boolean);
      const unknown = ids.filter(x => !allAttempts.has(x));
      if (unknown.length) throw new Error(`builds_on: no attempt ${unknown.join(', ')} — attempt ids look like "${t.id}.2"`);
      if (ids.length) rec.builds_on = [...new Set(ids)];
    }
    if (!sealed && a.artifacts != null) {
      const arts = (Array.isArray(a.artifacts) ? a.artifacts : [a.artifacts]).map(x => String(x).trim()).filter(Boolean);
      if (arts.length > 10) throw new Error('artifacts: 10 at most');
      for (const x of arts) {
        if (!/^https?:\/\/\S+/.test(x) || x.length > 400) throw new Error(`artifacts: each one a public URL, optionally followed by its sha256, 400 characters at most (got "${cutText(x, 60)}")`);
        if (a.public) assertNoLeak(x, 'artifact');
      }
      if (arts.length) rec.artifacts = arts;
    }
    const top = list.reduce((m, x) => Math.max(m, Number(String(x.id).split('.').pop()) || 0), 0);
    const aid = `${t.id}.${top + 1}`;
    const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
    appendTaskEvent({ ts: now(), node: origin.node, ev: 'attempt', id: origin.id, keyed: 'origin', aid, a: rec });
    const after = rebuildTaskCache();
    const head = outcome === 'review' ? `review of ${rec.of}: ${rec.check} ${rec.verdict}` : outcome + (rec.lens ? ` [${rec.lens}]` : '');
    journalAppend({ ts: now(), project: t.project, agent: author, kind: 'attempt', text: `~ attempt #${aid} on #${t.id} ${head}` });
    const standing = attemptStanding((after.attempts || {})[t.id] || []);
    const mine = rec.of ? standing.claims.find(c => c.id === rec.of) : standing.claims.find(c => c.id === aid);
    return { ok: true, id: aid, task: t.id, outcome, ...(mine ? { claim: mine } : {}), tried: after.tasks.find(x => x.id === t.id)?.tried };
  });
}
