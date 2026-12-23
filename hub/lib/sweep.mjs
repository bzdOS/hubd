/* sweep.mjs — tasks that close themselves once their acceptance command passes.
 *
 * A done task stayed open until somebody took a turn to close it: of 129 open tasks on one track a
 * good share were done — a branch merged, an automatic build gone green on its next run — and they
 * sat in every list as work. A task may carry `accept`, the command that shows it is done (the same
 * line a planner writes as the acceptance command of a task). `hub sweep` runs it for the open tasks
 * that have one, and exit 0 closes the task on the ground "accept: <command> → 0, <time>".
 *
 * What it will not do, each on purpose:
 *   - run a command for a task with no assignee, or whose assignee is no role on record with a
 *     working folder (`cwd`) on this node: the command runs where that role works (its card's
 *     runs_on, or node:), and another node's sweep runs it there — a folder of the same name on
 *     another node is another checkout, and its answer is not the role's;
 *   - run more often than every SWEEP_MIN_S (10 minutes) on a node, unless forced;
 *   - say anything about a command that fails: the task stays open, nobody is blamed, and the
 *     next sweep tries again;
 *   - touch a task without `accept`.
 * Who may write `accept` is checked when it is written (core.mjs, checkAccept): the project's head
 * or a fleet role. The timer is the node's: cron, a systemd timer, or a reactions.json rule
 * (`every: 10m`, a command `hub sweep`) in the MCP server that runs anyway. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HUB, JOURNAL_NODE, slugify, now } from './base/env.mjs';
import { nodeKey } from './core/presence-presence.mjs';
import { extractLinks } from './core/cards-read.mjs';
import { acceptMuteTail, SWEEP_CLOSE } from './core/tasks-fields.mjs';
import { isReviewHeld } from './core/tasks-review-state.mjs';
import { loadTasks } from './core/tasks-store.mjs';
import { roleRegistry } from './core/rules-read.mjs';
import { runTaskUpdate } from './core/tasks-update.mjs';
import { atomicWrite, readObject } from './base/fs.mjs';
import { ensureLocalIgnores, ensureGitignored } from './core/env-checks.mjs';

export const SWEEP_MIN_S = 600;
export const ACCEPT_TIMEOUT_S = 60;
const stampFile = () => path.join(HUB, '.sweep', `${JOURNAL_NODE}.json`);

/** One sweep. Returns what it looked at: closed, failed (kept open), skipped (and why), or that it
 *  is too soon. `dry` runs nothing and lists what it would run. */
export function runSweep({ force = false, dry = false, nowMs = Date.now(), timeoutS = ACCEPT_TIMEOUT_S, by = `sweep@${JOURNAL_NODE}` } = {}) {
  const last = readObject(stampFile(), null);
  if (!force && !dry && last && last.at && nowMs - Date.parse(last.at) < SWEEP_MIN_S * 1000) {
    return { tooSoon: true, last: last.at, next: new Date(Date.parse(last.at) + SWEEP_MIN_S * 1000).toISOString() };
  }
  const reg = roleRegistry();
  // A role's node is its card's runs_on, or node: when neither is there it runs wherever its folder
  // is. runs_on may name several nodes; the command runs on any of them that has the folder.
  const nodesOf = (r) => { const v = (r.attrs && (r.attrs.runs_on || r.attrs.node)) || ''; const l = extractLinks(v); return l.length ? l : v ? v.split(',').map(x => slugify(x.trim())).filter(Boolean) : []; };
  const here = (r) => { const n = nodesOf(r); return !n.length || n.some(x => nodeKey(x) === JOURNAL_NODE); };
  const out = { node: JOURNAL_NODE, closed: [], failed: [], skipped: [], ran: 0 };
  for (const t of loadTasks().tasks.filter(x => x.status === 'open' && x.accept)) {
    const role = t.assignee ? reg.get(t.assignee) : null;
    const cwd = role && role.attrs && role.attrs.cwd;
    // a task the projects it touches have not all ruled on is not closed by a check passing
    if (isReviewHeld(t)) { out.skipped.push({ id: t.id, why: 'held for cross-project review: the heads of the projects it touches have not all ruled' }); continue; }
    if (!t.assignee) { out.skipped.push({ id: t.id, why: 'no assignee: no working folder to run it in' }); continue; }
    if (!role || !cwd) { out.skipped.push({ id: t.id, why: `${t.assignee} is no role with a cwd on record` }); continue; }
    if (!here(role)) { out.skipped.push({ id: t.id, why: `${t.assignee} runs on ${nodesOf(role).join(', ')}` }); continue; }
    if (!fs.existsSync(cwd)) { out.skipped.push({ id: t.id, why: `${cwd} is not on this node` }); continue; }
    const mute = acceptMuteTail(t.accept);
    if (mute) { out.skipped.push({ id: t.id, why: `accept ends in ${mute}, which exits 0 whatever the check found: not run` }); continue; }
    if (dry) { out.skipped.push({ id: t.id, why: `would run in ${cwd}: ${t.accept}` }); continue; }
    out.ran++;
    const r = spawnSync('/bin/sh', ['-c', t.accept], { cwd, timeout: timeoutS * 1000, killSignal: 'SIGKILL', stdio: 'ignore',
      env: { ...process.env, HUBD_TASK: String(t.id), HUBD_AGENT: by } });
    if (r.status === 0) {
      const why = `accept: ${t.accept} → 0, ${now()}`;
      try { runTaskUpdate({ id: t.id, status: 'done', why, by, [SWEEP_CLOSE]: true }); out.closed.push({ id: t.id, why }); }
      catch (e) { out.failed.push({ id: t.id, why: 'closing failed: ' + e.message }); }
    } else {
      out.failed.push({ id: t.id, why: r.error && r.error.code === 'ETIMEDOUT' ? `ran past ${timeoutS} s` : r.signal ? `killed by ${r.signal}` : `exited ${r.status}` });
    }
  }
  if (!dry) {
    fs.mkdirSync(path.dirname(stampFile()), { recursive: true });
    if (!ensureLocalIgnores()) ensureGitignored('.sweep/');
    atomicWrite(stampFile(), JSON.stringify({ at: new Date(nowMs).toISOString(), closed: out.closed.length, ran: out.ran }) + '\n');
  }
  return out;
}
