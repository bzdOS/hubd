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
