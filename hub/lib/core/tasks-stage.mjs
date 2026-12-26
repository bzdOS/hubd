/**
 * tasks-stage.mjs — where an open task stands on its way to the trunk.
 */
import { signTaskEvent } from '../keys.mjs';
import { JOURNAL_NODE, TASK_EVENTS, now } from '../base/env.mjs';
import { assertProse, requireAuthor } from '../base/guard.mjs';
import { withLock } from '../base/fs.mjs';
import { appendTaskEvent } from './journal-read.mjs';
import { loadTasks, rebuildTaskCache, stampAfter } from './tasks-store.mjs';

/* ── The stage of a task ──
 *
 * The ladder is: work (no stage) -> review (the branch was handed in and awaits a decision) ->
 * ci (accepted: queued for the build and tests, then running) -> merged (in the trunk, awaiting
 * a release) -> done. A red build or a returned branch sends the task back to work with a mark.
 *
 * Whoever runs the gate writes it, one call per step. The record is `stage` on the task, set by
 * ordinary task events, beside the `branch` that lets the gate name a task without its id (ids
 * stay out of commit messages). A stop — the task waits for the owner — is a separate field,
 * `waits`, so the stage the task stood on is kept under it. */

export const STAGE_STATES = { review: [], ci: ['queued', 'running'], work: ['red', 'returned'], merged: [] };
const WAITS_MAX = 300;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const SHA = /^[0-9a-f]{7,64}$/;

/** The stage after `step`, or `{ ignored }` when the step speaks of a commit that is no longer the
 *  one on the task. Only handing a branch in (review) may change the commit. Pure. */
export function nextStage(was, step, ts) {
  const { at, state, sha } = step;
  if (at !== 'review' && was && was.sha && sha && was.sha !== sha)
    return { ignored: `the task stands at ${was.sha.slice(0, 12)}, not ${sha.slice(0, 12)}` };
  if (at === 'work' && !state) return { stage: null };
  const commit = sha || (was && was.sha) || null;
  // the wait is counted from entering the column: queued and running are one wait
  const since = was && was.at === at && was.sha === commit ? was.since : ts;
  return { stage: { at, ...(state ? { state } : {}), ...(commit ? { sha: commit } : {}), since, ts } };
}

/** `hub task stage`: move one task, or every open task bound to a branch. */
export function runTaskStage(a = {}) {
  const author = requireAuthor(a.by, 'by');
  const id = a.id == null ? '' : String(a.id);
  const branch = a.branch == null ? '' : String(a.branch);
  if (!id && !branch) throw new Error('id or branch required: hub task stage <id> | --branch <name>');
  if (branch && !BRANCH.test(branch)) throw new Error(`branch is a git branch name, got "${branch}"`);
  if (a.sha != null && !SHA.test(String(a.sha))) throw new Error('sha is the commit in hex, 7 to 64 characters');
  const at = a.at || null;
  if (at && !Object.hasOwn(STAGE_STATES, at)) throw new Error(`at is ${Object.keys(STAGE_STATES).join(', ')}, got "${at}"`);
  if (a.state != null && !(at && STAGE_STATES[at].includes(a.state)))
    throw new Error(`state of ${at || 'no stage'} is ${(at && STAGE_STATES[at].join(' or ')) || 'not taken'}, got "${a.state}"`);
  if (at === 'ci' && !a.state) throw new Error('at ci needs a state: queued or running');
  const waits = a.waits == null ? '' : String(a.waits).trim();
  if (waits.length > WAITS_MAX) throw new Error(`waits is ${waits.length} characters, ${WAITS_MAX} at most: one line`);
  if (waits) assertProse(waits, 'waits');
  if (waits && a.answered) throw new Error('waits and answered: one or the other');
  if (!at && !waits && !a.answered && !(id && branch))
    throw new Error('nothing to write: --at, --waits, --answered, or <id> --branch to bind a branch');

  return withLock(TASK_EVENTS, () => {
    const open = loadTasks().tasks.filter(t => t.status === 'open');
    const found = open.filter(t => (id ? String(t.id) === id : t.branch === branch));
    if (!found.length) {
      if (id) throw new Error(`no open task #${id}`);
      return { ok: true, tasks: [], note: `no open task holds branch ${branch}` };
    }
    const ts = now();
    const tasks = [];
    for (const t of found) {
      const patch = {};
      if (id && branch && t.branch !== branch) {
        patch.branch = branch;
        if (t.stage) patch.stage = null;   // another branch: its results are not this one's
      }
      let ignored = null;
      if (at) {
        const next = nextStage(patch.stage === null ? null : t.stage, { at, state: a.state, sha: a.sha && String(a.sha) }, ts);
        if (next.ignored) ignored = next.ignored;
        else if (next.stage || t.stage) patch.stage = next.stage;
      }
      if (waits) patch.waits = { by: author, what: waits, ts };
      else if (a.answered && t.waits) patch.waits = null;
      if (Object.keys(patch).length) {
        const origin = t._origin || { node: JOURNAL_NODE, id: t.id };
        appendTaskEvent(signTaskEvent({ ts: stampAfter(t), node: origin.node, ev: 'set', id: origin.id, keyed: 'origin', patch }, author));
      }
      const after = { ...t, ...patch };
      tasks.push({ id: t.id, project: t.project, branch: after.branch || null, stage: after.stage || null,
        waits: after.waits || null, ...(ignored ? { ignored } : {}) });
    }
    rebuildTaskCache();
    return { ok: true, tasks };
  });
}
