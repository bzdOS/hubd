// plan.mjs — the place of a ready task: being done, in somebody's queue, or free; and what goes first.
// 192 tasks of a hub were "ready", 108 of them written on one session: nothing said which of them
// anybody was at, and the order was the importance somebody had typed.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { ok, mktmp, cli, core, done } from './_h.mjs';
import { loopsIn, placeReady, planOrder, waysToGoals } from '../../hub/lib/plan.mjs';

const T = (id, x = {}) => ({ id, status: 'open', project: 'p', importance: 'normal', created: '2026-12-01 10:00', ...x });
const closure = (goal, ...ids) => new Map([['p', { goal, closure: new Set([goal, ...ids]) }]]);
const days = { today: '2026-12-29', today3: '2027-01-01' };

// the way to a goal: the longest chain holds it, so its start goes first
{
  const tasks = [T('goal', { depends_on: ['mid', 'side'] }), T('mid', { depends_on: ['deep'] }), T('deep'), T('side', { importance: 'high' }),
    T('loud', { importance: 'high' }), T('soon', { deadline: '2026-12-31' }), T('late', { deadline: '2026-12-20' }), T('old', { created: '2026-11-01 10:00' })];
  const ways = waysToGoals(tasks, closure('goal', 'mid', 'deep', 'side'));
  ok(['goal', 'mid', 'deep', 'side'].map(id => ways.get(id).steps).join() === '1,2,3,2' && !ways.has('loud'), 'steps: the tasks left on the longest chain, the goal among them');
  const order = planOrder({ ways, ...days });
  const sorted = [...tasks].reverse().sort(order).map(t => t.id);
  ok(sorted.join() === 'late,deep,side,mid,goal,soon,loud,old', `order: overdue, the way to the goal by what holds it longest, due soon, importance, age (${sorted})`);
}
// a diamond: the longer of two ways counts, whichever is met first
{
  const tasks = [T('goal', { depends_on: ['a', 'root'] }), T('a', { depends_on: ['b'] }), T('b', { depends_on: ['root'] }), T('root')];
  ok(waysToGoals(tasks, closure('goal', 'a', 'b', 'root')).get('root').steps === 4, 'steps: a short way beside the long one does not shorten it');
}
// a loop under the goal: no chain through it has a length, nothing hangs, and the loop is named as it goes round
{
  const tasks = [T('goal', { depends_on: ['x', 'fine'] }), T('x', { depends_on: ['y'] }), T('y', { depends_on: ['x', 'root'] }), T('root'), T('fine')];
  const ways = waysToGoals(tasks, closure('goal', 'x', 'y', 'root', 'fine'));
  ok(ways.get('fine').steps === 2 && ways.get('x').steps === 0 && ways.get('root').steps === 0, 'loop: its members and what only they need have no steps, the rest does');
  ok(JSON.stringify(loopsIn(tasks, ['x', 'y', 'goal'])) === '[["x","y"]]', 'loop: named without what stands behind it');
}
// places: a session's queue is one, over every project
{
  const ready = [T(1, { assignee: 'r', project: 'a' }), T(2, { assignee: 'r', importance: 'high' }), T(3, { assignee: 'r', created: '2026-11-01 10:00' }), T(4), T(5)];
  const at = placeReady(ready, { claims: new Map([['1', 'r'], ['5', 'q']]), order: planOrder({ ways: new Map(), ...days }) });
  ok(JSON.stringify([1, 2, 3, 4, 5].map(id => at.get(String(id)))) === JSON.stringify([{ state: 'doing', by: 'r' }, { state: 'queued', role: 'r', ahead: 1 },
    { state: 'queued', role: 'r', ahead: 2 }, { state: 'free' }, { state: 'doing', by: 'q' }]), 'places: doing by a claim, queued behind what the role has, free');
}
// the size of a large hub
{
  const tasks = Array.from({ length: 20000 }, (_, i) => T(`n-${i}`, { importance: i % 3 ? 'normal' : 'high', assignee: i % 4 ? `r${i % 40}` : null,
    created: `2026-1${i % 2}-0${1 + i % 9} 10:00`, depends_on: i % 100 ? [`n-${i - 1}`] : [] }));
  const started = process.cpuUsage(); // the work of this process, whatever else the machine is doing
  const ways = waysToGoals(tasks, new Map([['p', { goal: 'n-19999', closure: new Set(tasks.slice(-100).map(t => t.id)) }]]));
  const order = planOrder({ ways, ...days });
  placeReady(tasks, { claims: new Map(), order });
  const sorted = [...tasks].sort(order);
  const { user, system } = process.cpuUsage(started), took = (user + system) / 1000;
  ok(sorted[0].id === 'n-19900' && ways.get('n-19900').steps === 100 && took < 1500, `20000 tasks: ${Math.round(took)} ms`);
}

// on a hub: plan, agenda and now give one answer
const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
for (const [slug, attrs] of [['chat-head', { rank: 'head' }], ['chat-dev', { rank: 'worker', head: '[[chat-head]]' }]]) core.runResourceSet({ slug, type: 'role', attrs: { project: 'chat', ...attrs }, by: 'owner' });
const add = (text, extra = {}) => core.runTaskAdd({ project: 'chat', text, by: 'chat-head', ...extra }).task.id;
const loud = add('the loudest task of all', { importance: 'high', assignee: 'chat-dev' });
const short = add('release notes', { assignee: 'chat-dev' });
const deep = add('the key store survives a restart', { assignee: 'chat-dev' });
const mid = add('the encrypted backup restores', { depends_on: [deep], assignee: 'chat-dev' });
const epic = add('the tag: 1.0', { depends_on: [mid, short], assignee: 'chat-head' });
// a task of a project with a head is the head's from the start: nobody's work is where no head is
const free = core.runTaskAdd({ project: 'shed', text: 'a task of nobody', by: 'chat-head' }).task.id;
core.runGoal({ project: 'chat', task: epic, by: 'chat-head' });
core.runClaim({ project: 'chat', area: `task:${loud}`, agent: 'chat-dev' });

const tr = core.runTrajectory({}), ag = core.runAgenda({});
const place = (l) => JSON.stringify(l.map(t => [t.id, t.state, t.ahead ?? null, t.steps ?? null]));
ok(place(tr.ready) === JSON.stringify([[deep, 'queued', 1, 3], [short, 'queued', 2, 2], [loud, 'doing', null, null], [free, 'free', null, null]]),
  `plan: the order and the place of every ready task (${place(tr.ready)})`);
ok(place(ag.agentReady) === place(tr.ready) && core.runNext({ project: 'chat' }).task.id === deep, 'agenda and now: the same');
ok(tr.counts.doing === 1 && tr.counts.queued === 2 && tr.counts.free === 1 && tr.counts.ready === 4, 'plan: the counts of the three make up the ready ones');
const out = cli(['plan'], { env }).out;
ok(/READY NOW \(4\): 1 being done, 1 free, 2 in queues/.test(out) && new RegExp(`#${loud} .*\\(being done by chat-dev\\)`).test(out) &&
  new RegExp(`#${deep} .*\\(1 before it at chat-dev\\)`).test(out) && new RegExp(`#${free} .*\\(free\\)`).test(out), `CLI plan says it in words (${out})`);
ok(new RegExp(`#${free} .*\\(free\\)`).test(cli(['agenda'], { env }).out), 'CLI agenda too');
for (let i = 0; i < 5; i++) add(`more work ${i}`, { assignee: 'chat-dev' });
ok(/4 more behind them at chat-dev/.test(cli(['plan', 'chat'], { env }).out), 'CLI plan: a long queue is its first three and a number');

// no command makes a loop; two nodes that each add half of one do, and their logs meet here
appendFileSync(join(H, 'tasks.other.events.jsonl'), JSON.stringify({ ts: '2099-01-01 10:00', node: 'other', ev: 'set', id: deep, patch: { depends_on: [mid] }, by: 'chat-head' }) + '\n');
const looped = core.runTrajectory({ project: 'chat' });
ok(looped.loops.length === 1 && [...looped.loops[0]].sort().join() === [deep, mid].sort().join() && looped.cycles.length === 3, `a loop is named apart from what stands behind it (${JSON.stringify(looped.loops)})`);
ok(new RegExp(`LOOP .*: (#${deep} → #${mid} → #${deep}|#${mid} → #${deep} → #${mid})`).test(cli(['plan', 'chat'], { env }).out), 'CLI plan draws it');

done();
