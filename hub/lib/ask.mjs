/**
 * ask.mjs — a question only a person can answer, kept on the task it stops.
 *
 * Written into the text of a task, such a question left the task "ready": the plan offered it as work and
 * nobody was asked. Here it is the task's `waits` field (tasks-stage.mjs): the task is not ready while it
 * stands, the plan names it first, the question is said once in the chat of the project, and the answer
 * goes to whoever holds the task.
 */
import { journalAppend } from './core/journal-write.mjs';
import { runTaskStage } from './core/tasks-stage.mjs';
import { loadTasks } from './core/tasks-store.mjs';
import { taskTitle } from './core/views-read.mjs';
import { now, oneLine } from './base/env.mjs';
import { assertProse, requireAuthor } from './base/guard.mjs';
import { TASK_MSG_MAX, queueSendChecked } from './queue/send.mjs';

function openTask(id) {
  const t = loadTasks().tasks.find(x => String(x.id) === String(id ?? ''));
  if (!t) throw new Error(`no task #${id}`);
  if (t.status !== 'open') throw new Error(`task #${t.id} is ${t.status}: there is nothing to ask or answer`);
  return t;
}

// The field is what counts; a message that cannot be sent is named and undoes nothing.
function say(role, text, from, task) {
  try { queueSendChecked(role, text.slice(0, TASK_MSG_MAX), { from, task, newReader: true, aside: true }); return { role }; }
  catch (e) { return { role, error: e.message }; }
}

/** `hub task ask <id> "<question>"`: the task waits for a person until it is answered. */
export function runTaskAsk(a = {}) {
  const by = requireAuthor(a.by, 'by');
  const what = oneLine(a.question);
  if (!what) throw new Error('question required: one line a person can answer');
  const t = openTask(a.id);
  if (t.waits && t.waits.what === what) return { ok: true, id: t.id, question: what, asked: t.waits.ts, note: 'already asked, in these words' };
  runTaskStage({ id: t.id, waits: what, by });
  journalAppend({ ts: now(), project: t.project, agent: by, kind: 'task', text: `~ task #${t.id} asks a person: ${what}` });
  return { ok: true, id: t.id, question: what, said: [say(t.project, `? ${what}\n(#${t.id}: ${taskTitle(t.text)})`, by, t.id)] };
}

/** `hub task answer <id> "<answer>"`: the question is gone, the task is ready again, its holder is told. */
export function runTaskAnswer(a = {}) {
  const by = requireAuthor(a.by, 'by');
  const text = oneLine(a.text);
  if (!text) throw new Error('answer required: what was decided, one line');
  assertProse(text, 'answer');
  const t = openTask(a.id);
  if (!t.waits) throw new Error(`task #${t.id} asks nothing`);
  runTaskStage({ id: t.id, answered: true, by });
  journalAppend({ ts: now(), project: t.project, agent: by, kind: 'decision', text: `task #${t.id}: ${t.waits.what} -> ${text}` });
  const told = [...new Set([t.assignee, t.waits.by])].filter(r => r && r !== by);
  return { ok: true, id: t.id, question: t.waits.what, answer: text, said: told.map(r => say(r, `Answered: ${text}\n(asked: ${t.waits.what})`, by, t.id)) };
}

/** hub_task_ask: the question, or its answer. */
export function runAsk({ id, question, answer, by } = {}) {
  if ((question == null) === (answer == null)) throw new Error('question or answer: one of the two');
  return question != null ? runTaskAsk({ id, question, by }) : runTaskAnswer({ id, text: answer, by });
}
