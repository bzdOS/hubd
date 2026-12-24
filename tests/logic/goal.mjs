// goal.mjs — a project's goal: hub now hands out the work toward it first, hub plan shows the way.
// With 126 open tasks, nearly all high, hub now handed a worker the oldest high one, and the epic the
// track was for waited on open tasks neither now nor plan named first.
import { ok, mktmp, cli, core, done } from './_h.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
core.runResourceSet({ slug: 'chat-head', type: 'role', attrs: { rank: 'head', project: 'chat' }, by: 'owner' });
core.runResourceSet({ slug: 'chat-dev', type: 'role', attrs: { rank: 'worker', project: 'chat', head: '[[chat-head]]' }, by: 'owner' });

const add = (text, extra = {}) => core.runTaskAdd({ project: 'chat', text, importance: 'high', assignee: 'chat-dev', by: 'chat-head', ...extra }).task.id;
const old = add('the oldest high task, off the way to the tag');
const other = add('another high task, off the way too');
const deep = add('the key store survives a restart');           // goal <- mid <- deep
const mid = add('the encrypted backup restores', { depends_on: [deep] });
const side = add('the release notes for the tag');               // goal <- side
const epic = core.runTaskAdd({ project: 'chat', text: 'the tag: 1.0', tags: ['epic'], assignee: 'chat-head', depends_on: [mid, side], by: 'chat-head' }).task.id;

// without a goal: the oldest high task, as before
ok(core.runNext({ project: 'chat', assignee: 'chat-dev' }).task.id === old, 'no goal: hub now hands out the oldest high task');

// only the head (or a fleet role) sets it
ok(/head's to rule on/.test((() => { try { core.runGoal({ project: 'chat', task: epic, by: 'chat-dev' }); } catch (e) { return e.message; } })() || ''),
  'goal: a worker may not set the project\'s goal');
const set = core.runGoal({ project: 'chat', task: epic, by: 'chat-head' });
ok(set.ok && set.goal === epic && core.projectGoal('chat') === epic, `goal: the head sets it, the card holds it (${set.goal})`);

// with a goal: the work toward it first, transitively
const n = core.runNext({ project: 'chat', assignee: 'chat-dev' });
ok([deep, side].includes(n.task.id) && /on the way to the goal #/.test(n.why), `now: the goal's ready work first (${n.task.id}: ${n.why})`);
const f = core.runNext({ project: 'chat', for: 'chat-dev' });
ok([deep, side].includes(f.task.id) && /on the way to the goal/.test(f.why), `now --for: the same for a role (${f.task.id})`);
const c = cli(['now', 'chat', '--assignee', 'chat-dev'], { env });
ok(c.code === 0 && new RegExp(`^#(${deep}|${side}) `).test(c.out) && /why: on the way to the goal #/.test(c.out), 'CLI: hub now says it is on the way to the goal');

// plan: the way to the goal on its own line
const p = core.runTrajectory({ project: 'chat' });
ok(p.goal && p.goal.id === epic && p.goal.open === 4 && p.goal.ready.sort().join() === [deep, side].sort().join() &&
  p.goal.path.join() === [deep, mid, epic].join(), `plan: the goal, its open parts, what is ready, and its longest chain (${JSON.stringify(p.goal)})`);
const pc = cli(['plan', 'chat'], { env });
ok(new RegExp(`GOAL #${epic}: 4 open on the way; ready now: `).test(pc.out) && new RegExp(`path: #${deep} → #${mid} → #${epic}`).test(pc.out),
  'CLI: hub plan prints the goal line and its path');

// hub goal with no id says what it is
const g = cli(['goal', 'chat'], { env });
ok(new RegExp(`goal of chat: #${epic} \\(open\\) the tag: 1.0`).test(g.out) && /4 open on the way; ready now: #/.test(g.out), 'CLI: hub goal <project> reads it back');

// done parts drop out; the goal's work runs out and the rest comes back
for (const id of [deep, mid, side]) core.runTaskUpdate({ id, status: 'done', why: 'test: closed on what the test checked', by: 'chat-dev' });
ok(core.runNext({ project: 'chat', assignee: 'chat-dev' }).task.id === old, 'now: once the goal\'s parts are done, the rest by importance again');
ok(core.runGoal({ project: 'chat', clear: true, by: 'chat-head' }).goal === null && core.projectGoal('chat') === null, 'goal: cleared by the head');

// a role switched off holds nothing: "ready now" of the goal, agenda and plan leaves its tasks out
core.runResourceSet({ slug: 'chat-off', type: 'role', attrs: { rank: 'worker', project: 'chat', head: '[[chat-head]]' }, by: 'owner' });
const parked = add('the push token is renewed', { assignee: 'chat-off', deadline: '2020-01-01' });
core.runTaskUpdate({ id: epic, depends_on: [parked], status: 'open', by: 'chat-head' });
core.runGoal({ project: 'chat', task: epic, by: 'chat-head' });
ok(core.runGoal({ project: 'chat' }).ready.includes(parked), 'off: a live role\'s task is ready work');
core.runResourceSet({ slug: 'chat-off', type: 'role', attrs: { status: 'off' }, by: 'owner' });
const g2 = core.runGoal({ project: 'chat' }), ag = core.runAgenda({ project: 'chat' }), tr = core.runTrajectory({ project: 'chat' });
ok(!g2.ready.includes(parked) && g2.off.join() === String(parked), `off: the goal names it apart, not as ready (${g2.ready} / ${g2.off})`);
ok(ag.offRoles.some(r => r.role === 'chat-off') && !ag.agentReady.some(t => t.id === parked) && ag.overdue.some(t => t.id === parked),
  'off: agenda does not offer it as ready work, and its date still shows');
ok(!tr.ready.some(t => t.id === parked) && !tr.goal.ready.includes(parked) && tr.goal.off.join() === String(parked), 'off: plan agrees');
ok(/ready now: .*; on a role switched off: #/.test(cli(['goal', 'chat'], { env }).out), 'off: the CLI says it');

done();
