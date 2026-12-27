/**\n * tasks-update.mjs — changing a task and retagging tasks.\n */
import { signTaskEvent } from '../keys.mjs';
import { isDefectTask, defectFields, defectRefusal, DEFECT_BYPASS } from '../defect.mjs';
import { JOURNAL_NODE, TASK_EVENTS, now, oneLine, slugify } from '../base/env.mjs';
import { assertProse, requireAuthor } from '../base/guard.mjs';
import { withLock } from '../base/fs.mjs';
import { canonProject, projectCards, projectSlugSet } from './cards-read.mjs';
import { ownerRoles, projectHeadFor, refuseOffRole, roleRegistry, sameAuthor } from './rules-read.mjs';
import { releaseTaskClaims } from './claims-store.mjs';
import { appendTaskEvent } from './journal-read.mjs';
import { isHeldTask, isHoldTag, standing } from './views-next.mjs';
import { journalAppend } from './journal-write.mjs';
import { loadTasks, rebuildTaskCache, stampAfter } from './tasks-store.mjs';
import {
  SWEEP_CLOSE, TASK_CATS, checkAccept, checkCloser, checkTextOwner, dependsOnGuard, handsInTo, linkHints, nextStage, normalizeCat, pausePhrases, pauseWarning, requireCloseWhy,
  requireTaskText, resolveDeadline, stripPause,
} from './tasks-fields.mjs';
import { reviewHoldError, reviewState, reviewView, reviewWaitLines } from './tasks-review-state.mjs';
import { staleResourceHint } from './tasks-dossier.mjs';
import { reviewAfterEdit } from './tasks-commands.mjs';

export function runTaskUpdate(a) {
  // `id` first: which task is the primary argument, and reporting the author as the
  // problem when the caller has not even said what to update sends it looking in the
  // wrong place.
  if (a.id == null || a.id === '') throw new Error('id required: the task id as hub_task_list reports it');
  const author = requireAuthor(a.by, 'by');
  /* A task is open or done. The CLI passed --status through as typed, and "closed" and
   * "in_progress" were written as they came: five tasks that neither the open list nor the closed
   * one showed, for a month. */
  if (a.status != null && a.status !== 'open' && a.status !== 'done')
    throw new Error(`status is open or done, got "${a.status}": to close a task, status=done with why`);
  if (a.text != null) { requireTaskText(a.text); assertProse(a.text, 'task text'); }
  const res = withLock(TASK_EVENTS, () => {
    const db = loadTasks();
    const t = db.tasks.find(x => String(x.id) === String(a.id));
    if (!t) throw new Error('no task #' + a.id);
    const patch = {};
    // `importance` belongs here too: hub_task_add accepts it, so a task could be
    // given a priority at creation and never change it again, while `deadline` right
    // next to it was editable. Passing it to update returned ok and silently did nothing.
    for (const k of ['status', 'importance', 'text', 'deadline', 'assignee']) if (a[k] != null) patch[k] = a[k];
    if (a.assignee != null && String(a.assignee).trim() && slugify(a.assignee) !== slugify(t.assignee || ''))
      refuseOffRole(a.assignee, `task #${t.id}`);
    /* A task filed under a name that is no project (a queue, a node) had no way out: update could
     * not move it, and the audit could only keep listing it. The target has to be a project with
     * a card, so a move cannot make a second stray. */
    if (a.project != null && String(a.project).trim()) {
      const to = canonProject(a.project);
      if (!projectCards({ includeReserved: true }).some(c => canonProject(c.slug) === to))
        throw new Error(`no card for ${a.project}: a task moves to a project the hub holds (hub card)`);
      if (to !== t.project) { patch.project = to; patch.previousProject = t.project; }
    }
    if (a.text != null && a.text !== t.text) {
      checkTextOwner(t, a.text, author);
      /* A task's text is appended to, not replaced (task 370: a head meaning to add a decision wiped
       * the requirement and its fallback plan, and believed the original lost). A text that does
       * not continue the old one is a replacement: refused unless asked for by name, and then the
       * old text stays on the task as previousText. */
      const old = String(t.text || '').replace(/\s+$/, '');
      if (!String(a.text).startsWith(old)) {
        if (a.replace !== true)
          throw Object.assign(new Error(`the new text of #${t.id} does not continue the old one, so it would replace it. ` +
            `To add to it, send the old text whole and the addition after it (hub_task_get gives the old text). ` +
            `To replace it, say so: replace: true (CLI: --replace); the old text is then kept as previousText.`), { code: 'text-replace' });
        patch.previousText = t.text;
      }
    }
    if (patch.deadline) patch.deadline = resolveDeadline(patch.deadline);
    // a closed or reopened task stands on no stage and waits for nobody: the null is what every fold reads
    if (a.status != null && a.status !== t.status) for (const k of ['stage', 'waits']) if (t[k]) patch[k] = null;
    if (a.accept != null) {
      const c = checkAccept(a.accept, t.project, author);
      patch.accept = c; patch.acceptBy = c ? author : null;
    }
    // taking the assignee off an open task hands it back to its project's head, not to nobody
    let ownerWarning = null;
    if (a.assignee != null && !String(a.assignee).trim() && (patch.status || t.status) === 'open') {
      const owner = projectHeadFor(t.project);
      patch.assignee = owner.head || '';
      ownerWarning = owner.warning;
    }
    // cat and tags move together: an off-enum cat becomes a tag (see normalizeCat), so
    // editing either one has to recompute both from the task's current pair.
    if (a.cat != null || a.tags != null) {
      const norm = normalizeCat(a.cat != null ? a.cat : t.cat, a.tags != null ? a.tags : t.tags);
      patch.cat = norm.cat;
      patch.tags = norm.tags;
    }
    if (Array.isArray(a.depends_on)) patch.depends_on = a.depends_on;
    if (Array.isArray(a.resources)) patch.resources = a.resources.map(slugify);
    let depGuard = { warnings: [] };
    if (Array.isArray(a.depends_on)) depGuard = dependsOnGuard(db, t.id, a.depends_on);
    // said again only when this write touches the text, the links or the tags: an edit of the date says nothing new
    if (a.text != null || Array.isArray(a.depends_on) || a.tags != null) {
      const hints = linkHints(db, { id: t.id, text: patch.text ?? t.text, deps: patch.depends_on ?? t.depends_on, tags: patch.tags ?? t.tags });
      if (hints.length) depGuard = { ...depGuard, warnings: [...(depGuard.warnings || []), ...hints] };
    }
    /* Closing a closed task is a no-op, not a second closing. `DONE:` in a report closes
     * ids without asking, and two agents finishing the same handoff both report it (task
     * #189 was closed twice, 34 minutes apart, by two sessions) — which used to append a
     * second done event and move `done` to the later timestamp, so every count downstream
     * saw two closes and the task's own lifespan silently grew by the gap. The attempt is
     * still worth a line in the journal: it says two sessions believed they owned it. */
    const reclose = a.status === 'done' && t.status === 'done';
    let defectBypass = null, handedIn = null;
    if (reclose) delete patch.status;
    else if (a.status === 'done') {
      /* Before the closer check, which lets a task with no assignee, its author and a fleet role
       * through: a task held for external review closes only after the review, whoever asks.
       * Only an owner role closes past it. */
      const hold = ownerRoles().some(o => sameAuthor(author, o)) ? null : reviewHoldError(t, 'closed');
      if (hold) throw hold;
      const foreign = checkCloser(t, author, a); patch.done = now(); patch.why = requireCloseWhy(a.why, t.id);
      // a defect closes on its class fixed, not its symptom (task 396; see defect.mjs)
      if (isDefectTask(t)) {
        const { missing } = defectFields(a.why);
        if (missing.length && a.force !== true) throw Object.assign(new Error(defectRefusal(t.id, missing)), { code: 'defect-ground', defectMissing: missing });
        if (missing.length) {
          patch.why = DEFECT_BYPASS + missing.join(', ') + ': ' + patch.why;
          defectBypass = missing;
        }
      }
      if (foreign) patch.why = foreign + patch.why;
      const head = a[SWEEP_CLOSE] ? null : handsInTo(t, author);
      if (head) {
        handedIn = { to: head, why: patch.why };
        for (const k of ['status', 'done', 'why']) delete patch[k];
        patch.assignee = head;
        patch.stage = nextStage(t.stage, { at: 'review' }, now()).stage;
      }
    }
    else if (a.status != null && t.status === 'done') patch.why = null;   // reopened: the old ground no longer holds
    if (reclose && !Object.keys(patch).length) {
      journalAppend({ ts: now(), project: t.project, agent: author, kind: 'task',
        text: '= task #' + t.id + ' already closed' + (t.done ? ' ' + t.done : '') + ' — no-op' });
      return { ok: true, noop: 'already-done', closedAt: t.done || null, task: t, ...(depGuard.warnings && depGuard.warnings.length ? { warnings: depGuard.warnings } : {}) };
    }
    // Key the set to the task's ORIGIN (node,id) — NOT this writer's node + finalId — so the
    // unchanged reducer resolves it to the canonical task even when THIS node historically
    // collided on the finalId (else `set` mis-hits the writer's own remapped task). _origin
    // is supplied by the fold; fall back to writer/finalId for pre-migration caches.
    const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
    // `keyed: 'origin'` is not decoration: an origin-keyed set and a legacy final-id-keyed set
    // are otherwise BYTE-IDENTICAL while meaning different tasks (pine updating its own
    // remapped task emits exactly what "update the visible #169" used to emit). The reader
    // cannot guess, so new writes say which convention they use and old ones keep the
    // best-effort heuristic they were written under.
    // A privileged change names its author and is signed with the author's key when this machine
    // holds it (docs/signatures.md, the sign-and-warn step).
    appendTaskEvent(signTaskEvent({ ts: stampAfter(t), node: origin.node, ev: 'set', id: origin.id, keyed: 'origin', patch }, author));
    // new text or resources: who must rule is read again, and the verdicts on the old ones stop counting
    const reviewed = (a.text != null || Array.isArray(a.resources)) ? reviewAfterEdit(t, { ...t, ...patch }, origin, author) : null;
    const folded = rebuildTaskCache();
    /* Say WHAT changed, not just that something did. The line used to read "~ task #N → edited"
     * for every non-status edit, so the single most useful event in a coordination log — somebody
     * took this task — was indistinguishable from a typo fix in its text. A reader scanning the
     * journal needs the new owner, the new priority, the new date; that is the whole reason the
     * line exists. */
    /* WHAT REACHES THE JOURNAL, AND WHAT STAYS IN THE EVENT LOG.
     *
     * The journal is the owner's memory prosthesis and has to stay readable by a person. Measured
     * on a live hub it was not: of 2642 entries, 1211 were task echo, and 725 of those were this
     * line. `~ task #pine-66 → @opencode-bsdos` is not something a human reads for meaning —
     * every field of it is already in tasks.<node>.events.jsonl at full fidelity, which is where a
     * machine looks anyway.
     *
     * So a field edit no longer writes here at all. But the spec that asked for this wanted `kind:
     * task` gone entirely, and that would have been wrong: of 467 "-> done" echoes, 83 were the
     * ONLY journal trace that the task was ever closed, because closing through the CLI never wrote
     * a `done` entry — the assumption that hub_report already covers closures is false for that
     * path. Deleting them would have erased 83 closures from the readable record to remove noise.
     *
     * A CLOSURE IS NARRATIVE, so it is promoted rather than dropped: `kind: 'done'`, carrying the
     * task's text, which is what a person scanning the month actually needs. A reopen is an event
     * too and keeps its line. Everything else — assignee, dates, tags, deps, text fixes — is
     * bookkeeping and now lives in exactly one place.
     *
     * ASSIGNMENT STAYS TOO. The comment this replaces made the case and it still holds: "somebody
     * took this task" is the single most useful event in a coordination log, and it is 33 of the
     * 725 lines, not the bulk. What goes is attribute maintenance — text fixes, tags, deps,
     * resources, importance, dates, and the bare "edited" that said nothing at all. The dividing
     * line is not verbosity, it is whether a person reconstructing the month needs it: who holds
     * a task and what state it is in, yes; which of its fields was touched, no.
     *
     * `kind: 'task'` survives for creation (runTaskAdd), assignment and non-done status, and that
     * matters beyond taste: BOOKKEEPING_KINDS excludes `task` from the card-freshness signal
     * precisely so that filing a task does not count as the project having moved. Promoting
     * creation to `note` would silently undo that fix. */
    if (!a.quiet) {
      const bits = [];
      if (a.status && a.status !== 'done') bits.push(a.status);
      if (patch.assignee != null && !handedIn) bits.push('@' + patch.assignee);
      if (handedIn) journalAppend({ ts: now(), project: t.project, agent: author, kind: 'handoff', task: t.id,
        text: `#${t.id} handed in to ${handedIn.to}, who closes it: ${handedIn.why}` });
      if (patch.done) {
        journalAppend({ ts: now(), project: t.project, agent: author, kind: 'done', task: t.id, why: patch.why,
          text: '#' + t.id + ' ' + String(t.text || '').slice(0, 160) + ' — why: ' + (patch.why.length > 160 ? patch.why.slice(0, 159) + '…' : patch.why) });
      }
      if (bits.length) {
        journalAppend({ ts: now(), project: t.project, agent: author, kind: 'task',
          text: '~ task #' + t.id + ' → ' + bits.join(', ') });
      }
    }
    // a defect closed past its guard is a line of its own, whatever else this write says or keeps quiet
    if (defectBypass) journalAppend({ ts: now(), project: t.project, agent: author, kind: 'task', task: t.id, bypass: 'defect-ground',
      text: `! defect #${t.id} closed with force, without ${defectBypass.join(', ')} in its ground` });
    const resourceHint = patch.done ? staleResourceHint(t) : null;
    const task = { ...t, ...patch };
    if (patch.status && patch.status !== 'done') delete task.done;   // as the fold does
    if (ownerWarning) depGuard = { ...depGuard, warnings: [...(depGuard.warnings || []), ownerWarning] };
    let review = null;
    if (reviewed) {
      const now1 = folded.tasks.find(x => x.id === t.id);
      review = now1 ? reviewView(now1) : null;
      const st = now1 ? reviewState(now1) : null;
      depGuard = { ...depGuard, warnings: [...(depGuard.warnings || []),
        st ? (st.held ? `#${t.id} is HELD for external review (${Object.keys(st.touches).join(', ')}): ${reviewWaitLines(now1, st, roleRegistry()).join('; ')}.`
                      : `#${t.id} touches ${Object.keys(st.touches).join(', ')}; filed by an owner role, so it is recorded and not held.`)
           : `#${t.id} no longer touches another project: its external review is released.`] };
    }
    // a pause written into the text in words: said when this write wrote it, and nothing paused it
    if (a.text != null && a.text !== t.text) {
      const said = pauseWarning(t.id, a.text);
      if (said && !standing(folded.tasks).has(String(t.id))) depGuard = { ...depGuard, warnings: [...(depGuard.warnings || []), said] };
    }
    return { ok: true, task, ...(handedIn ? { handedIn: handedIn.to } : {}), ...(review ? { review } : {}), ...(defectBypass ? { defectBypass } : {}), ...(resourceHint ? { resourceHint } : {}), ...(depGuard.warnings && depGuard.warnings.length ? { warnings: depGuard.warnings } : {}) };
  });
  /* A closed task holds nothing. `hub claim --task` marks a task started, and closing it used to
   * leave that mark live until its TTL ran out: the role's work queue still showed the task as
   * somebody's, and hub_context listed a claim on work that was finished. A reclose releases too —
   * a claim taken after the first close (or one that outlived it) is just as stale. Taken after
   * the task lock is let go, so the two locks are never held together. */
  if (a.status === 'done') {
    // The close is on disk by now: claims that cannot be read are a warning, not a failed close.
    try {
      const released = releaseTaskClaims(res.task.id);
      if (released) res.released = released;
    } catch (e) {
      res.claimsKept = `claims on #${res.task.id} not released: ${e.message}`;
    }
  }
  return res;
}

/* ── A pause as one record ──
 * The mark, the reason, who and when, on the one task paused; what only it needs stands with it
 * (standing, views-next.mjs). The `hold` tag goes with the record, so a hubd from before it holds the
 * task too. No text is touched, and nothing on the parts. */
const HOLD_WHY_MAX = 300;
function writeHold(a, change) {
  if (a.id == null || a.id === '') throw new Error('id required: the task id as hub_task_list reports it');
  const author = requireAuthor(a.by, 'by');
  return withLock(TASK_EVENTS, () => {
    const db = loadTasks();
    const t = db.tasks.find(x => String(x.id) === String(a.id));
    if (!t) throw new Error('no task #' + a.id);
    if (t.status !== 'open') throw new Error(`task #${t.id} is ${t.status}: there is nothing to pause or release`);
    const { patch, said } = change(t, author, db);
    const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
    appendTaskEvent(signTaskEvent({ ts: stampAfter(t), node: origin.node, ev: 'set', id: origin.id, keyed: 'origin', patch }, author));
    const after = rebuildTaskCache().tasks;
    journalAppend({ ts: now(), project: t.project, agent: author, kind: 'task', text: `~ task #${t.id} ${said}` });
    return { id: t.id, before: standing(db.tasks), after: standing(after), tasks: after };
  });
}

export function runTaskHold(a = {}) {
  const why = oneLine(a.why);
  if (!why) throw new Error('why required: whose word pauses it, and when');
  if (why.length > HOLD_WHY_MAX) throw new Error(`why is ${why.length} characters, ${HOLD_WHY_MAX} at most: the word and its date`);
  assertProse(why, 'hold why');
  const r = writeHold(a, (t, by) => ({ said: 'paused: ' + why,
    patch: { hold: { why, by, ts: now() }, ...((t.tags || []).some(isHoldTag) ? {} : { tags: [...(t.tags || []), 'hold'] }) } }));
  // what stands with it, and which of its parts stays free because something else needs it
  const under = [...r.after].filter(([, p]) => String(p.root) === String(r.id)).map(([id]) => id);
  const part = new Set([String(r.id), ...under]);
  const stillFree = r.tasks.filter(x => x.status === 'open' && !r.after.has(String(x.id)) &&
    r.tasks.some(g => part.has(String(g.id)) && (g.depends_on || []).map(String).includes(String(x.id))));
  return { ok: true, id: r.id, why, stands: under.length,
    ...(stillFree.length ? { free: stillFree.map(x => ({ id: x.id, neededBy: r.tasks.filter(g => g.status === 'open' && !r.after.has(String(g.id)) &&
      (g.depends_on || []).map(String).includes(String(x.id))).map(g => g.id) })) } : {}) };
}

export function runTaskRelease(a = {}) {
  const r = writeHold(a, (t, by, db) => {
    if (!isHeldTask(t)) {
      const p = standing(db.tasks).get(String(t.id));
      throw new Error(p ? `#${t.id} is not paused itself: it stands because only #${p.root} needs it (hub task release ${p.root})` : `#${t.id} is not paused`);
    }
    return { said: 'released', patch: { ...(t.hold ? { hold: null } : {}), tags: (t.tags || []).filter(x => !isHoldTag(x)) } };
  });
  const still = r.after.get(String(r.id));
  return { ok: true, id: r.id, released: [...r.before.keys()].filter(id => !r.after.has(id)).length,
    ...(still ? { note: `#${r.id} still stands: only #${still.root} needs it` } : {}) };
}

/* The pause phrases already written into open tasks, taken out: listed first, applied on request.
 * Only from a task that stands by a mark, since the words are otherwise all that pauses it. The old
 * text stays on the task as previousText. */
export function runTaskPauseText(a = {}) {
  const tasks = loadTasks().tasks;
  const still = standing(tasks);
  const set = a.project ? projectSlugSet(a.project) : null;
  const rows = tasks.filter(t => t.status === 'open' && (!set || set.has(t.project)))
    .map(t => ({ id: t.id, project: t.project, paused: still.has(String(t.id)), phrases: pausePhrases(t.text), text: t.text }))
    .filter(x => x.phrases.length);
  const shown = rows.map(({ text, ...x }) => x);
  if (!a.apply) return { apply: false, count: rows.length, tasks: shown };
  const by = requireAuthor(a.by, 'by');
  const done = [], left = [];
  for (const x of rows) {
    const text = stripPause(x.text);
    if (!x.paused && !a.unheld) left.push({ id: x.id, why: 'nothing pauses it but these words: hub task hold first' });
    else if (!text) left.push({ id: x.id, why: 'the pause is all its text says' });
    else try { runTaskUpdate({ id: x.id, text, replace: true, by, quiet: true }); done.push(x.id); }
    catch (e) { left.push({ id: x.id, why: e.message }); }
  }
  if (done.length) journalAppend({ ts: now(), project: 'general', agent: by, kind: 'note',
    text: `pause phrases taken out of ${done.length} task text(s), the old texts kept as previousText` });
  return { apply: true, count: rows.length, changed: done, left, tasks: shown };
}

/* Soft migration for the off-enum categories already in a base: move each one into `tags`.
 * Append-only, as the task-log contract requires — this replays them through runTaskUpdate,
 * which writes `set` events; no file is rewritten and no field is dropped. Dry by default:
 * a migration you cannot preview first is a migration nobody runs twice.
 * The per-task journal lines are suppressed (quiet) in favour of ONE summary entry — a
 * migration is a single act, and 37 identical "~ task edited" lines would flood every brief
 * and whatsnew across the mesh with something no reader needs item by item. */
export function runTaskRetag(a = {}) {
  const offEnum = (t) => {
    const v = String(t.cat ?? '').trim().toLowerCase();
    return v && !TASK_CATS.includes(v);
  };
  const affected = loadTasks().tasks.filter(offEnum)
    .map(t => ({ id: t.id, project: t.project, cat: t.cat, tag: slugify(t.cat) }));
  if (!a.apply) return { apply: false, count: affected.length, tasks: affected };
  const by = requireAuthor(a.by, 'by');
  let moved = 0;
  const failed = [];
  for (const x of affected) {
    try { runTaskUpdate({ id: x.id, cat: x.cat, by, quiet: true }); moved++; }
    catch { failed.push(x.id); }
  }
  if (moved) journalAppend({ ts: now(), project: 'general', agent: by, kind: 'note',
    text: `cat→tags: ${moved} task(s) moved off-enum categories into tags (${[...new Set(affected.map(x => x.tag))].join(', ')})` });
  return { apply: true, count: affected.length, moved, failed, tasks: affected };
}
