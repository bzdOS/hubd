/**
 * duty.mjs — hub duty: the one list of what moves for nobody (duty-list.mjs), read from this hub.
 */
import { runTaskList } from './core/tasks-commands.mjs';
import { movements } from './core/tasks-dossier.mjs';
import { loadTasks } from './core/tasks-store.mjs';
import { dutyList } from './duty-list.mjs';
import { resolveQueueRoot } from './queue/files.mjs';
import { dutyConfig, onDutyFor, openLetters } from './queue/letters.mjs';

export function runDuty({ limit = 10, nowMs = Date.now() } = {}) {
  const duty = dutyConfig(), moved = movements(loadTasks());
  const mine = (project) => onDutyFor(duty, project);
  const tasks = runTaskList({ status: 'open' }).tasks.map(t => ({ ...t, lastMoved: moved(t), here: mine(t.project) }));
  const letters = [...openLetters(resolveQueueRoot(), { nowMs })].filter(([p]) => mine(p)).flatMap(([, l]) => l);
  return { duty: duty.role || null, ...dutyList(tasks, letters, nowMs, { limit }) };
}

/** What the role on duty gets with "no letters": the head of its list, so the duty is done by whoever asks for mail
 *  and is not a rule a session forgets with its context. {} for every other role. */
export const dutyHead = (role) => {
  if (dutyConfig().role !== role) return {};
  const { total, counts, rows } = runDuty({ limit: 3 });
  return total ? { duty: { total, counts, rows } } : {};
};

export const dutyRows = (rows) => rows.map(x => `${(x.kinds || [x.kind]).join(', ')}  ${x.kind === 'letter' ? x.id : '#' + x.id} [${x.project}]${x.from ? ' from ' + x.from : ''}${x.assignee ? ' @' + x.assignee : ''}  ${x.age}${x.holds ? `, holds up ${x.holds}` : ''}\n  ${x.text}\n` +
  x.outcomes.map(o => '  ' + o).join('\n')).join('\n\n');
