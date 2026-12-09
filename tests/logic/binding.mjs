// binding.mjs — a role's turn with no order and an attempt with no verdict are states the hub closes
// itself (task 409), not debts it waits for an agent to pay. Measured 09.12: two thirds of the
// fleet's tokens were bound to no task, and half the attempts had no outcome.
//   - steps with no order behind them go to the tasks the role's hub calls in them named (a head
//     reviewing, a session claiming or reporting), as a review: tokens to the task, no attempt;
//   - an attempt ends with how it ended: accepted or rejected by a head, closed by its own role
//     (done), dropped when an order moved the role to other work, abandoned after a day idle.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, core, done, REPO } from './_h.mjs';

const sessions = await import(path.join(REPO, 'hub/lib/sessions.mjs'));
const stats = await import(path.join(REPO, 'hub/lib/stats.mjs'));
const by = 'dev-test';
const T = [1, 2, 3, 4].map(i => core.runTaskAdd({ project: 'alpha', text: `work ${i}`, by }).task.id);
ok(T.join(',') === 'cedar-1,cedar-2,cedar-3,cedar-4', 'fixture: four tasks');

const B = Date.UTC(2026, 9, 1, 10, 0);
const at = (m) => B + m * 60000;
const ROWS = [];
let seq = 0;
const nid = (p) => `${p}${String(++seq).padStart(4, '0')}`;
const sess = (id, agent, t0, t1) => ROWS.push({ table: 'session', row: { id, parent_id: null, directory: '/w', time_created: t0, time_updated: t1, agent,
  cost: 0, tokens_input: 0, tokens_output: 0, tokens_reasoning: 0, tokens_cache_read: 0, tokens_cache_write: 0 } });
function msg(sid, t, role, agent, parts) {
  const mid = nid('m');
  ROWS.push({ table: 'message', row: { id: mid, session_id: sid, time_created: t, data: JSON.stringify(role === 'user' ? { role, agent } : { role, agent, providerID: 'p', modelID: 'm' }) } });
  for (const [pt, d] of parts) ROWS.push({ table: 'part', row: { id: nid('p'), message_id: mid, session_id: sid, time_created: pt, data: JSON.stringify(d) } });
}
const step = (t, n) => [t, { type: 'step-finish', tokens: { input: n, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }];
const call = (t, tool, input, output) => [t, { type: 'tool', tool, state: { status: 'completed', input, output: JSON.stringify(output), time: { start: t, end: t } } }];
const text = (t, s) => [t, { type: 'text', text: s }];
const hdr = (id, task) => `## 2026-10-01 10:00 · from head-a · id ${id} · task #${task}`;

// the head: no order ever; it reads #cedar-1 and reports a verdict on it (its steps are one run of one model)
sess('h-1', 'head-a', at(0), at(3));
msg('h-1', at(0), 'user', 'head-a', [text(at(0), 'look at the board')]);
msg('h-1', at(1), 'assistant', 'head-a', [step(at(1), 100), call(at(1), 'hubd_hub_task_get', { id: 'cedar-1' }, { id: 'cedar-1' }),
  call(at(2), 'hubd_hub_report', { project: 'alpha', text: 'VERDICT: accept #cedar-1 — good', agent: 'head-a' }, { ok: true })]);
msg('h-1', at(3), 'assistant', 'head-a', [step(at(3), 7)]);
// a worker: ordered on #cedar-2, then an order for #cedar-3 moves it on; it closes #cedar-3 itself
sess('w-1', 'worker-a', at(10), at(20));
msg('w-1', at(10), 'user', 'worker-a', [text(at(10), hdr('cedar-21', 'cedar-2') + '\n\ndo two')]);
msg('w-1', at(11), 'assistant', 'worker-a', [step(at(11), 50)]);
msg('w-1', at(12), 'user', 'worker-a', [text(at(12), hdr('cedar-22', 'cedar-3') + '\n\ndrop that, do three')]);
msg('w-1', at(13), 'assistant', 'worker-a', [step(at(13), 30),
  call(at(14), 'hubd_hub_report', { project: 'alpha', text: 'DONE: #cedar-3', agent: 'worker-a' }, { ok: true, project: 'alpha', done: ['cedar-3'] })]);
// another worker: ordered on #cedar-4, then silent for days
sess('w-2', 'worker-b', at(20), at(22));
msg('w-2', at(20), 'user', 'worker-b', [text(at(20), hdr('cedar-23', 'cedar-4') + '\n\ndo four')]);
msg('w-2', at(21), 'assistant', 'worker-b', [step(at(21), 20)]);
// the last thing the ledger holds is two days later, so worker-b's silence is a day and more
sess('h-2', 'head-a', at(2 * 24 * 60), at(2 * 24 * 60 + 1));
msg('h-2', at(2 * 24 * 60), 'user', 'head-a', [text(at(2 * 24 * 60), 'later')]);
msg('h-2', at(2 * 24 * 60 + 1), 'assistant', 'head-a', [step(at(2 * 24 * 60 + 1), 1), call(at(2 * 24 * 60 + 1), 'hubd_hub_context', { cwd: '/w' }, { project: 'alpha' })]);

const f = path.join(mktmp(), 'rows.jsonl');
fs.writeFileSync(f, ROWS.map(r => JSON.stringify(r)).join('\n') + '\n');
await sessions.runSessionsIngest({ rows: f, db: 'a' });
core.runReport({ project: 'alpha', text: 'VERDICT: accept #cedar-1 — good', by: 'head-a' });

const S = stats.runStats({ check: true });
const row = (id) => S.rows.find(x => x.task === id);
ok(S.check.ok, '--check: every token still bound, unbound or a probe\'s, exactly');
ok(row('cedar-1') && row('cedar-1').tokens === 107 && row('cedar-1').attempts === 0,
  'no order: the head\'s steps go to the task its hub calls named, as a review, not an attempt');
ok(S.summary.unbound.tokens === 1, 'no order and no task named: those steps alone stay unbound');
const A = S.summary.attempts;
ok(A.dropped === 1 && A.done === 1 && A.abandoned === 1 && A.unknown === 0 && A.open === 0,
  'attempts: one dropped for other work, one closed by its own role, one abandoned; none left unknown');
const att = (id) => stats.runStats({ task: id }).task.attemptList[0];
ok(att('cedar-2').outcome === 'dropped' && att('cedar-3').outcome === 'done' && att('cedar-4').outcome === 'abandoned', 'each attempt says how it ended');

// the head closes #cedar-2 later: nobody took it up after the dropped attempt, so the work it did was taken
core.journalAppend({ ts: '2026-10-01 11:00', project: 'alpha', agent: 'head-a', kind: 'done', text: '#cedar-2 work 2' });
ok(stats.runStats({ task: 'cedar-2' }).task.attemptList[0].outcome === 'accept', 'a dropped attempt whose task the head closes later, with no later attempt, is accepted');
// and a dropped attempt on a task another role took up is not credited with that role's close
sess('w-3', 'worker-c', at(30), at(31));
msg('w-3', at(30), 'user', 'worker-c', [text(at(30), hdr('cedar-24', 'cedar-2') + '\n\ntake two over')]);
msg('w-3', at(31), 'assistant', 'worker-c', [step(at(31), 5)]);
const f2 = path.join(mktmp(), 'rows2.jsonl');
fs.writeFileSync(f2, ROWS.map(r => JSON.stringify(r)).join('\n') + '\n');
await sessions.runSessionsIngest({ rows: f2, db: 'a' });
const L2 = stats.runStats({ task: 'cedar-2' }).task.attemptList;
ok(L2.find(x => x.role === 'worker-a').outcome === 'dropped' && L2.find(x => x.role === 'worker-c').outcome === 'accept',
  'a dropped attempt whose task another role took up stays dropped; the close is that role\'s');

done();
