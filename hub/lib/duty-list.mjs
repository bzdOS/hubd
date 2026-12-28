/**
 * duty-list.mjs — what moves for nobody, in the order the role on duty takes it. Pure: tasks, letters and the time in, rows out.
 *
 * A letter in a project's chat without an answer; a task nobody holds, or held by a role switched off; a ready task
 * without movement for days; a task whose dependencies nobody has looked at. A task is one row whatever it lacks.
 * Order: letters, then the tasks that hold up the most others, then by age. The age runs from the letter or the last
 * movement, so passing a thing on does not make it young.
 */
import { parseTs } from './base/env.mjs';
import { textMark } from './prep.mjs';

const STUCK_DAYS = 3;
const MIN = 60000, DAY = 86400000;
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 120);
const ageText = (ms) => (ms >= DAY ? Math.floor(ms / DAY) + 'd' : ms >= 60 * MIN ? Math.floor(ms / (60 * MIN)) + 'h' : Math.max(0, Math.floor(ms / MIN)) + 'm');

/** `tasks`: the open ones, each with lastMoved, assigneeOff, pausedBy as the task list marks them, and here: false for
 *  one outside the duty's projects (it still holds others up). `letters`: open letters, letters.mjs. */
export function dutyList(tasks, letters, nowMs, { limit = 10 } = {}) {
  const age = (ts) => { const t = ts ? parseTs(ts).getTime() : NaN; return Number.isFinite(t) ? Math.max(0, nowMs - t) : 0; };
  const open = new Set(tasks.map(t => String(t.id))), holds = new Map();
  for (const t of tasks) for (const d of t.depends_on || []) holds.set(String(d), (holds.get(String(d)) || 0) + 1);
  const rows = letters.map(l => ({ kind: 'letter', id: l.id, project: l.project, from: l.from, since: l.ts, ageMs: age(l.ts), text: oneLine(l.text), outcomes: [
    `hub queue send ${l.project} "<answer>" --from <you>`,
    `hub queue forward ${l.id} <role> --from <you>`,
    `hub queue ack ${l.project} ${l.id} --no-answer --by <you>`] }));
  for (const t of tasks) {
    if (t.here === false || t.pausedBy) continue;
    const id = String(t.id), ageMs = age(t.lastMoved || t.created), kinds = [], outcomes = [];
    if (!t.assignee || t.assigneeOff) {
      kinds.push('unowned');
      outcomes.push(`hub task update ${id} --assignee <role> --by <you>`);
    }
    if (!t.waits && !t.review?.held && !(t.depends_on || []).some(d => open.has(String(d))) && ageMs >= STUCK_DAYS * DAY) {
      kinds.push('stuck');
      outcomes.push(`hub task done ${id} --why "<what was measured>" --by <you>`,
        `hub queue send ${t.assignee && !t.assigneeOff ? t.assignee : '<role>'} "where does #${id} stand?" --from <you> --task ${id}`);
    }
    if (t.links?.mark !== textMark(t.text)) {
      kinds.push('unlinked');
      outcomes.push(`hub task update ${id} --needs <ids> --by <you>`, `hub task linked ${id} --by <you>`);
    }
    if (kinds.length) rows.push({ kind: kinds[0], kinds, id, project: t.project, assignee: t.assignee || null, holds: holds.get(id) || 0, since: t.lastMoved || t.created || null, ageMs, text: oneLine(t.text), outcomes });
  }
  rows.sort((a, b) => (b.kind === 'letter') - (a.kind === 'letter') || (b.holds || 0) - (a.holds || 0) || b.ageMs - a.ageMs || String(a.id).localeCompare(String(b.id)));
  const counts = { letter: 0, unowned: 0, stuck: 0, unlinked: 0 };
  for (const r of rows) for (const k of r.kinds || [r.kind]) counts[k]++;
  return { total: rows.length, counts, oldest: rows.length ? ageText(Math.max(...rows.map(r => r.ageMs))) : null,
    rows: rows.slice(0, limit).map(({ ageMs, ...r }) => ({ ...r, age: ageText(ageMs) })) };
}
