// closeguard.mjs — closing a task is its assignee's. A worker answering a side question named
// another role's task on a DONE: line and closed an owner's task, twice in three days; the rule in
// its loop text did not stop the tool. Closing takes the assignee, the author, the project's
// heads, a fleet role, the owner, or a sweep on the accept its head set. Reopening is not guarded.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, core, done } from './_h.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
const role = (slug, attrs) => core.runResourceSet({ slug, type: 'role', attrs, by: 'owner' });
role('app-head', { rank: 'head', project: 'app', status: 'live' });
role('app-dev', { rank: 'worker', project: 'app', head: '[[app-head]]' });
role('app-ops', { rank: 'worker', project: 'app', head: '[[app-head]]' });
role('fleet-desk', { rank: 'fleet' });
const W = 'free -m on the node = 812 MB used of 2 GB, the measure script printed OK';
const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
const add = (by = 'app-head') => core.runTaskAdd({ project: 'app', text: 'the node memory is measured', assignee: 'app-ops', by }).task;
const st = (id) => core.runTaskGet({ id }).task.status;

const t1 = add();
const m = err(() => core.runTaskUpdate({ id: t1.id, status: 'done', why: W, by: 'app-dev' }));
ok(/is assigned to app-ops: app-dev may not close it/.test(m) && st(t1.id) === 'open', `task_update: another worker is refused, by the assignee's name (${m.slice(0, 70)})`);

core.runReport({ project: 'app', by: 'app-dev', text: `FACT: I did not restart the node\nDONE: ${t1.id}` });
ok(st(t1.id) === 'open', 'DONE: in a report by another worker: the task stays open');
const r = core.runReport({ project: 'app', by: 'app-dev', text: `FACT: still not me\nDONE: ${t1.id}` });
ok(r.doneNotYours && r.doneNotYours[0].assignee === 'app-ops' && /app-ops's/.test(r.doneNotYoursNote) && !r.done.includes(t1.id),
  'the report says which task is whose, and does not count it as done');
const c = cli(['report', `FACT: x\nDONE: ${t1.id}`, '-p', 'app', '--agent', 'app-dev'], { env });
ok(/not closed: #\S+ is app-ops's/.test(c.out), 'CLI report: the author sees it');

ok(!err(() => core.runTaskUpdate({ id: t1.id, status: 'done', why: W, by: 'app-ops-k3x9' })) && st(t1.id) === 'done', 'the assignee closes, under a session suffix too');
ok(!err(() => core.runTaskUpdate({ id: t1.id, status: 'open', by: 'app-dev' })) && st(t1.id) === 'open', 'reopening is not guarded');
const t2 = add('app-dev');
ok(!err(() => core.runTaskUpdate({ id: t2.id, status: 'done', why: W, by: 'app-dev' })), 'the author closes');
const t3 = add();
ok(!err(() => core.runTaskUpdate({ id: t3.id, status: 'done', why: W, by: 'app-head' })), "the project's head closes");
const t4 = add();
ok(!err(() => core.runTaskUpdate({ id: t4.id, status: 'done', why: W, by: 'fleet-desk' })), 'a fleet role closes');
fs.writeFileSync(path.join(H, 'owner-roles.json'), JSON.stringify(['owner']));
const t5 = add();
ok(!err(() => core.runTaskUpdate({ id: t5.id, status: 'done', why: W, by: 'owner' })), 'the owner closes');
const t6 = core.runTaskAdd({ project: 'app', text: 'nobody holds this one', by: 'app-head' }).task;
core.runTaskUpdate({ id: t6.id, assignee: '', by: 'app-head' });
const u = core.runTaskGet({ id: t6.id }).task;
ok(u.assignee ? true : !err(() => core.runTaskUpdate({ id: t6.id, status: 'done', why: W, by: 'app-dev' })), 'a task with no assignee closes as before');
const t7 = add();
{ const e7 = err(() => core.runTaskUpdate({ id: t7.id, status: 'done', why: W, by: 'sweep@x', [core.SWEEP_CLOSE]: true })); ok(!e7, `a sweep closes on its own mark (${e7})`); }
const t8 = add();
ok(/may not close/.test(err(() => core.runTaskUpdate({ id: t8.id, status: 'done', why: W, by: 'sweep@x', _sweep: true }))), 'a "sweep" by name or a plain flag is no sweep');

// a hub with no role cards is left as it was
// a close by someone else, said by name (documented, not offered by the refusal): it goes through, and the ground says whose task it was (task 386)
{
  const tf = add();
  const m2 = err(() => core.runTaskUpdate({ id: tf.id, status: 'done', why: W, by: 'app-dev' }));
  ok(/dispatch of your own, close that task's id/.test(m2) && !/force/i.test(m2), 'the refusal says to close one\'s own dispatch, and does not hand over the flag');
  ok(!err(() => core.runTaskUpdate({ id: tf.id, status: 'done', why: W, by: 'app-dev', force: true })) && st(tf.id) === 'done' &&
    /^closed by app-dev, not by its assignee app-ops: free -m/.test(core.runTaskGet({ id: tf.id }).task.why),
    'with force: true another worker closes it, and the ground says it was not the assignee\'s close');
  const tc = add();
  const cf = cli(['task', 'done', tc.id, '--why', W, '--force', '--by', 'app-dev'], { env });
  ok(cf.code === 0 && st(tc.id) === 'done' && /^closed by app-dev/.test(core.runTaskGet({ id: tc.id }).task.why), 'CLI: hub task done --force does the same');
  const to = add();
  ok(!err(() => core.runTaskUpdate({ id: to.id, status: 'done', why: W, by: 'app-ops' })) && !/^closed by/.test(core.runTaskGet({ id: to.id }).task.why),
    'the assignee\'s own close carries no such mark');
}
// a worker whose card says `closes: head` hands its work in; its head closes
{
  role('box-dev', { rank: 'worker', project: 'app', head: '[[app-head]]', closes: 'head' });
  const box = (by = 'app-head') => core.runTaskAdd({ project: 'app', text: 'the root is built from nothing', assignee: 'box-dev', by }).task;
  const on = (id) => core.runTaskGet({ id }).task;
  const tb = box();
  ok(/needs a ground/.test(err(() => core.runTaskUpdate({ id: tb.id, status: 'done', by: 'box-dev' }))) && on(tb.id).assignee === 'box-dev', 'handing in needs a ground, as closing does');
  const cb = cli(['task', 'done', tb.id, '--why', W, '--by', 'box-dev'], { env });
  const b = on(tb.id);
  ok(cb.code === 0 && /handed in to app-head/.test(cb.out) && b.status === 'open' && b.assignee === 'app-head' && b.stage.at === 'review' && !b.done && !b.why,
    `the task stays open, in review, with the head (${cb.out.trim().slice(0, 80)})`);
  const line = core.journalSince(1).find(e => e.task === tb.id && e.kind === 'handoff');
  ok(line && line.agent === 'box-dev' && line.text.includes(W), 'the journal says who handed it in and on what ground');
  ok(/may not close/.test(err(() => core.runTaskUpdate({ id: tb.id, status: 'done', why: W, by: 'box-dev' }))), 'handed in, it is not the worker\'s to close');
  core.runTaskUpdate({ id: tb.id, assignee: 'box-dev', by: 'app-head' });
  const rb = core.runReport({ project: 'app', by: 'box-dev', text: `FACT: ${W}\nDONE: ${tb.id}` });
  ok(rb.handedIn && rb.handedIn[0].to === 'app-head' && !rb.done.length && st(tb.id) === 'open', 'returned and reported DONE: handed in again, not counted as closed');
  core.runTaskUpdate({ id: tb.id, status: 'done', why: W, by: 'app-head' });
  ok(on(tb.id).status === 'done' && !on(tb.id).stage, 'the head closes it');
  const own = box('box-dev');
  core.runTaskUpdate({ id: own.id, status: 'done', why: W, by: 'box-dev' });
  ok(st(own.id) === 'done', 'a task the worker filed itself is its own to close');
  role('app-head', { status: 'off' });
  const late = core.runTaskAdd({ project: 'app', text: 'nobody is left to check this', assignee: 'box-dev', by: 'fleet-desk' }).task;
  core.runTaskUpdate({ id: late.id, status: 'done', why: W, by: 'box-dev' });
  ok(st(late.id) === 'done', 'with its head switched off there is nobody to hand in to: it closes');
}
const S = mktmp(); core.setHubBase(S); core.ensureHubDirs();
const s1 = core.runTaskAdd({ project: 'app', text: 'solo work', assignee: 'someone', by: 'solo-dev' }).task;
ok(!err(() => core.runTaskUpdate({ id: s1.id, status: 'done', why: W, by: 'solo-ops' })), 'no role cards: anyone closes, as before');

done();
