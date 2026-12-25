/* prep.mjs — a task made ready for a plain executor, as data.
 *
 * A task is written by whoever saw the need, in the words they had: on one fleet hub the median
 * open task was 1800 to 4500 characters of prose, not one of 278 carried a check a machine could
 * run, and the turns of the workers on them ended `partial` almost as often as `done`. What stood
 * in the way was seldom the model: in a week of 2170 lessons bound to tasks, 221 named the
 * dispatch itself (no right to do what it asked, a path that was not there, an order that could
 * be read two ways). And a task nobody had cut took 60 to 170 turns of one week on its own.
 *
 * So a strong role goes over a task before a plain one takes it, and leaves what it found ON the
 * task: the steps in order, the files they touch, the one command that shows the work is done,
 * and the traps already hit. That is the prep. It is bound to the text it was written for, and
 * the lessons the task has gathered since say when it stopped being good enough:
 *
 *   none      nobody has prepared the task
 *   fresh     prepared, and nothing since says otherwise
 *   stale     the text changed after the prep was written
 *   returned  a turn after the prep ended on the dispatch itself (RETURN_CLASSES): prepare it again
 *   big       more turns since the prep than a prepared task should take, still open: cut it
 *   kept      a strong role read the task as it is now and wrote no new prep, saying why
 *
 * `kept` is what a decision looks like to a program: written as prose in the journal it names no
 * task a reader can trust, so the same task came back on the list every time the list was read.
 * It is a field of the prep (`kept`: why, by, ts, mark), bound to the text like the prep, and the
 * lessons after it are judged from it: a new text or a turn the dispatch stopped opens it again.
 *
 * Nothing here reads the hub or the clock: the caller passes the task, its lessons and the
 * limits, so the same inputs give the same state on every node (tests/logic/prep.mjs). */
import { createHash } from 'node:crypto';
import { oneLine } from './base/env.mjs';

/* The obstacle classes that are a fault of the dispatch, not of the turn: what a better prep
 * removes. `environment` (a red base, a busy device) and `model` are not the task's to fix. */
const RETURN_CLASSES = ['unclear-dispatch', 'path', 'permissions'];
export const PREP_LIMITS = { steps: 7, stepChars: 300, files: 12, fileChars: 200, traps: 6, trapChars: 300, checkChars: 1000, bigTurns: 12, windowDays: 7 };

const asList = (v) => (v == null ? [] : (Array.isArray(v) ? v : [v])).map(oneLine).filter(Boolean);

/** What a prep is bound to: the task's text, trailing space aside. 16 hex digits of its sha256. */
export const textMark = (text) => createHash('sha256').update(String(text ?? '').replace(/\s+$/, '')).digest('hex').slice(0, 16);

/* The shape of a prep, checked when it is written: a writer sees the refusal, a reader never meets
 * a prep it has to guess at. Steps are the point, so they are counted and kept short: eight steps
 * are two tasks, and a step of a paragraph is the prose the prep was to replace. A file is a path
 * inside the repository, since an absolute one names a single machine's checkout. */
export function checkPrep(a = {}, lim = PREP_LIMITS) {
  const steps = asList(a.steps), files = asList(a.files), traps = asList(a.traps), check = oneLine(a.check);
  if (!steps.length) throw new Error('prep: steps required, 1 to ' + lim.steps + ': each one action a worker does and can show done, in the order they are done');
  if (steps.length > lim.steps)
    throw new Error(`prep: ${steps.length} steps, ${lim.steps} at most. A task of more steps is more than one task: cut it ` +
      '(hub_task_add for each part, the parts in depends_on of this one) and prepare the parts.');
  const long = steps.findIndex(s => s.length > lim.stepChars);
  if (long >= 0) throw new Error(`prep: step ${long + 1} is ${steps[long].length} characters, ${lim.stepChars} at most: one action, one line`);
  if (files.length > lim.files) throw new Error(`prep: ${files.length} files, ${lim.files} at most: name the ones the steps change, a directory for a group`);
  for (const f of files) {
    if (f.length > lim.fileChars) throw new Error(`prep: file "${f.slice(0, 60)}…" is over ${lim.fileChars} characters`);
    if (f.startsWith('/') || f.startsWith('~') || f.split('/').includes('..'))
      throw new Error(`prep: file "${f}" is not a path inside the repository: write it from the repository root (lib/src/a.dart), so it holds in every checkout`);
  }
  if (traps.length > lim.traps) throw new Error(`prep: ${traps.length} traps, ${lim.traps} at most: the ones a worker would walk into, not the task's history`);
  const longTrap = traps.findIndex(s => s.length > lim.trapChars);
  if (longTrap >= 0) throw new Error(`prep: trap ${longTrap + 1} is ${traps[longTrap].length} characters, ${lim.trapChars} at most`);
  if (!check) throw new Error('prep: check required: the one command that shows the work is done (exit 0 when it is), run in the repository');
  if (check.length > lim.checkChars) throw new Error(`prep: check is over ${lim.checkChars} characters; put it in a script and name the script`);
  return { steps, files, traps, check };
}

/** A lesson's turn ended on the dispatch itself. */
const isReturn = (r) => RETURN_CLASSES.includes(r && r.outcome_class);
const after = (r, ts) => String(r.ts || '') > String(ts || '');

const hasSteps = (p) => !!p && Array.isArray(p.steps) && p.steps.length > 0;

/* Where a task's prep stands. `retros` are the task's lessons, oldest first (the fold's order).
 * A lesson by the prep's own author is the author's turn on the task, not a worker's verdict on
 * the prep, so it neither returns the prep nor counts as a turn spent under it. */
export function prepState(t, retros = [], lim = PREP_LIMITS) {
  const p = t && t.prep;
  const kept = p && p.kept;
  if (!kept && !hasSteps(p)) return { state: 'none' };
  const last = kept || p;   // the last word of a strong role on this task
  if (last.mark && last.mark !== textMark(t.text)) return { state: 'stale', since: last.ts || null };
  const since = retros.filter(r => after(r, last.ts) && r.by !== last.by);
  const back = since.filter(isReturn);
  if (back.length) {
    return { state: 'returned', since: last.ts || null, turns: since.length, returns: back.length,
      facts: back.slice(-2).map(r => ({ ts: r.ts, by: r.by, class: r.outcome_class, learned: r.learned || '' })) };
  }
  if (t.status === 'open' && since.length >= lim.bigTurns) return { state: 'big', since: last.ts || null, turns: since.length };
  return { state: kept ? 'kept' : 'fresh', since: last.ts || null, turns: since.length };
}

/* The tasks a strong role should go over, worst first: a prep a worker sent back, a task that
 * outgrew its prep, a prep the text moved from under, then the unprepared ones — those workers
 * have already stumbled on before those nobody has touched. `tasks` are the ones that can be
 * started (the caller leaves out the blocked, the held and the owner's); `retrosOf(id)` gives a
 * task's lessons; `sinceTs` is where the window for an unprepared task's troubles begins. */
const ORDER = { returned: 0, big: 1, stale: 2, none: 3 };
export function prepQueue(tasks = [], retrosOf = () => [], { lim = PREP_LIMITS, sinceTs = '', isWorker = () => false } = {}) {
  const rows = [];
  let fresh = 0, kept = 0;
  for (const t of tasks) {
    const retros = retrosOf(t.id) || [];
    const st = prepState(t, retros, lim);
    if (st.state === 'fresh') { fresh++; continue; }
    if (st.state === 'kept') { kept++; continue; }
    const row = { id: t.id, project: t.project || null, assignee: t.assignee || null, forWorker: !!isWorker(t.assignee),
      state: st.state, text: String(t.text || '').replace(/\s+/g, ' ').slice(0, 120) };
    if (st.state === 'none') {
      // an unprepared task is judged by what its turns in the window already showed
      const win = retros.filter(r => after(r, sinceTs));
      const back = win.filter(isReturn);
      row.turns = win.length; row.returns = back.length;
      if (back.length) row.facts = back.slice(-2).map(r => ({ ts: r.ts, by: r.by, class: r.outcome_class, learned: r.learned || '' }));
      if (win.length >= lim.bigTurns) row.big = true;
    } else {
      row.turns = st.turns ?? 0; row.returns = st.returns ?? 0;
      if (st.facts) row.facts = st.facts;
      row.preparedAt = st.since; row.preparedBy = (t.prep.kept || t.prep).by || null;
    }
    row.reason = reasonOf(row, lim);
    rows.push(row);
  }
  rows.sort((x, y) => ORDER[x.state] - ORDER[y.state] || (y.returns - x.returns) || (y.turns - x.turns) ||
    (Number(y.forWorker) - Number(x.forWorker)) || (String(x.id) < String(y.id) ? -1 : 1));
  const counts = { fresh, kept, none: 0, stale: 0, returned: 0, big: 0 };
  for (const r of rows) counts[r.state]++;
  return { counts, rows };
}

function reasonOf(r, lim) {
  if (r.state === 'returned') return `${r.returns} turn(s) since the prep ended on the dispatch itself: prepare it again from what they hit`;
  if (r.state === 'big') return `${r.turns} turns since the prep and still open (${lim.bigTurns} is the bound): cut it into parts`;
  if (r.state === 'stale') return 'the text changed after the prep: read it again and prepare for the text as it is, or record why none is needed (keep)';
  if (r.big) return `not prepared, ${r.turns} turns in ${lim.windowDays} days` + (r.returns ? `, ${r.returns} of them on the dispatch itself` : '') + ': cut it into parts, prepare each';
  if (r.returns) return `not prepared, ${r.returns} of ${r.turns} turn(s) in ${lim.windowDays} days ended on the dispatch itself`;
  return r.turns ? `not prepared, ${r.turns} turn(s) in ${lim.windowDays} days` : 'not prepared, not started';
}

/* What the prep bought, counted on lessons: a turn is `under` a prep when the task had one written
 * before the turn and by somebody else. The latest prep is the only one a task keeps, so a turn
 * under an earlier prep counts as unprepared: the number errs against the prep, never for it. */
export function prepEffect(tasks = [], retrosOf = () => [], { sinceTs = '' } = {}) {
  const blank = () => ({ turns: 0, done: 0, partial: 0, no: 0, returns: 0, tasks: 0 });
  const out = { prepared: blank(), unprepared: blank() };
  for (const t of tasks) {
    const p = t.prep && Array.isArray(t.prep.steps) && t.prep.steps.length ? t.prep : null;
    const seen = { prepared: false, unprepared: false };
    for (const r of (retrosOf(t.id) || [])) {
      if (!after(r, sinceTs) || (r.trigger && r.trigger !== 'turn')) continue;
      const k = p && after(r, p.ts) && r.by !== p.by ? 'prepared' : 'unprepared';
      if (p && r.by === p.by && after(r, p.ts)) continue;   // the author's own turn says nothing about the prep
      const b = out[k];
      b.turns++; seen[k] = true;
      if (r.result === 'done' || r.result === 'partial' || r.result === 'no') b[r.result]++;
      if (isReturn(r)) b.returns++;
    }
    if (seen.prepared) out.prepared.tasks++;
    if (seen.unprepared) out.unprepared.tasks++;
  }
  for (const b of Object.values(out)) {
    b.doneShare = b.turns ? Math.round(1000 * b.done / b.turns) / 10 : null;
    b.returnShare = b.turns ? Math.round(1000 * b.returns / b.turns) / 10 : null;
  }
  return out;
}

/** The prep as the lines a worker reads: the steps numbered, then files, check and traps. */
export function renderPrep(p, state) {
  const kept = p && p.kept ? [`no new prep, by ${p.kept.by || '?'} ${p.kept.ts || ''}: ${p.kept.why}`] : [];
  if (!hasSteps(p)) return kept;
  const head = `prep by ${p.by || '?'} ${p.ts || ''}`.trim() + (state && state !== 'fresh' ? ` · ${state.toUpperCase()}` : '');
  const out = [head, ...p.steps.map((s, i) => `  ${i + 1}. ${s}`)];
  if ((p.files || []).length) out.push('  files: ' + p.files.join(', '));
  if (p.check) out.push('  check: ' + p.check);
  for (const x of (p.traps || [])) out.push('  trap: ' + x);
  return [...out, ...kept.map(x => '  ' + x)];
}
