// sweep.mjs — a task closes itself once its acceptance command passes. Done tasks sat open until
// somebody took a turn to close them, and every list counted them as work.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, core, done } from './_h.mjs';
import { runSweep } from '../../hub/lib/sweep.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
const W = mktmp();   // the worker's folder
const role = (slug, attrs) => core.runResourceSet({ slug, type: 'role', attrs, by: 'owner' });
role('app-head', { rank: 'head', project: 'app' });
role('app-dev', { rank: 'worker', project: 'app', head: '[[app-head]]', cwd: W });
role('app-far', { rank: 'worker', project: 'app', head: '[[app-head]]', cwd: W, runs_on: 'some-other-node' });
role('app-far2', { rank: 'worker', project: 'app', head: '[[app-head]]', cwd: W, node: 'some-other-node' });   // node: instead of runs_on
role('app-both', { rank: 'worker', project: 'app', head: '[[app-head]]', cwd: W, runs_on: `[[some-other-node]], [[${core.JOURNAL_NODE}]]` });
const add = (text, extra = {}) => core.runTaskAdd({ project: 'app', text, assignee: 'app-dev', by: 'app-head', ...extra });
const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };

// who may write it, and what it may be
ok(/head's to rule on/.test(err(() => add('the build is green', { accept: 'test -f built', by: 'app-dev' }))), 'accept: a worker may not set it');
ok(/cannot fail/.test(err(() => add('the build is green', { accept: 'true' }))), 'accept: "true" accepts nothing and is refused');
ok(/cannot fail/.test(err(() => add('the build is green', { accept: 'echo ok' }))), 'accept: "echo …" is refused too');
ok(/its last stage, head, exits 0 whatever came before/.test(err(() => add('the branch is merged', { accept: 'false | head -1' }))), 'accept: a pipeline ending in a filter is refused, and told why');
ok(!err(() => add('the branch has commits', { accept: 'git log a..b | grep -q .' })), 'accept: a pipeline ending in grep -q is fine');
ok(!err(() => add('the branch has a commit', { accept: 'test -n "$(git log a..b | head -1)"' })), 'accept: a filter inside $( ) under test is fine');
ok(/accept command of a task of app is its head's/.test(err(() => add('x', { accept: 'test -f y', by: 'app-dev' }))), 'accept: the refusal names accept, not a law');
ok(/one line/.test(err(() => add('the build is green', { accept: 'test -f a\ntest -f b' }))), 'accept: one line only');

const pass = add('the build is green', { accept: 'test -f built && test "$HUBD_TASK" != ""' }).task;
const fail = add('the release is tagged', { accept: 'test -f tagged' }).task;
const far = add('the far box is up', { accept: 'test -f built', assignee: 'app-far' }).task;
const far2 = add('the far box is up too', { accept: 'test -f built', assignee: 'app-far2' }).task;
const both = add('both boxes are up', { accept: 'test -f built', assignee: 'app-both' }).task;
const plain = add('write the notes').task;
// a mute accept already on record (written before the check existed) is skipped by a sweep, not run
const muted = add('an old accept', { accept: 'test -f built' }).task;
const o = muted._origin || { node: core.JOURNAL_NODE, id: muted.id };
fs.appendFileSync(core.TASK_EVENTS, JSON.stringify({ ts: core.now(), node: o.node, ev: 'set', id: o.id, keyed: 'origin', patch: { accept: 'false | head -1' } }) + '\n');
core.rebuildTaskCache();

ok(pass.accept && pass.acceptBy === 'app-head', `accept: the head sets it, the task holds it and who set it (${pass.acceptBy})`);

// dry: runs nothing, says what it would
const d = runSweep({ dry: true });
ok(d.ran === 0 && d.skipped.some(x => x.id === pass.id && /would run in/.test(x.why)), 'sweep --dry: names the command, runs nothing');

// a passing command closes, a failing one stays open and silent, another node's role is left alone
fs.writeFileSync(path.join(W, 'built'), '');
const r = runSweep({ force: true });
ok(r.closed.some(x => x.id === pass.id), `sweep: exit 0 closes the task (${JSON.stringify(r.closed)})`);
const pt = core.runTaskGet({ id: pass.id }).task;
ok(pt.status === 'done' && /^accept: test -f built .* → 0, /.test(pt.why || pt.closeWhy || JSON.stringify(pt)), 'sweep: closed on the ground "accept: <cmd> → 0, <time>"');
ok(r.failed.some(x => x.id === fail.id && /exited 1/.test(x.why)) && core.runTaskGet({ id: fail.id }).task.status === 'open', 'sweep: a failing command keeps the task open');
ok(r.skipped.some(x => x.id === far.id && /runs on some-other-node/.test(x.why)) && core.runTaskGet({ id: far.id }).task.status === 'open', "sweep: another node's role is not run here");
ok(r.skipped.some(x => x.id === far2.id && /runs on some-other-node/.test(x.why)) && core.runTaskGet({ id: far2.id }).task.status === 'open', "sweep: a card's node: is its node too: a folder of that name here is another checkout");
ok(r.closed.some(x => x.id === both.id), 'sweep: runs_on naming several nodes, this one among them: run here');
ok(r.skipped.some(x => x.id === muted.id && /ends in head/.test(x.why)) && core.runTaskGet({ id: muted.id }).task.status === 'open', 'sweep: a mute accept on record is not run; the task stays open');
ok(![...r.closed, ...r.failed, ...r.skipped].some(x => x.id === plain.id), 'sweep: a task without accept is not touched');

// not more often than every 10 minutes
ok(runSweep().tooSoon === true, 'sweep: a second run within 10 minutes does nothing');

// update: the head sets and clears it; a worker cannot
ok(/head's to rule on/.test(err(() => core.runTaskUpdate({ id: fail.id, accept: 'test -f x', by: 'app-dev' }))), 'update: a worker may not change accept');
ok(core.runTaskUpdate({ id: fail.id, accept: '', by: 'app-head' }) && !core.runTaskGet({ id: fail.id }).task.accept, 'update: "" clears it');

// CLI
const c = cli(['task', 'add', 'the docs build', '-p', 'app', '--assignee', 'app-dev', '--accept', 'test -f built', '--by', 'app-head'], { env });
ok(c.code === 0 && /added/.test(c.out), 'CLI: task add --accept');
const s = cli(['sweep', '--force'], { env });
ok(s.code === 0 && /closed #\S+: accept: test -f built → 0/.test(s.out) && /1 closed/.test(s.out), `CLI: hub sweep closes it (${s.out.trim().split('\n').pop()})`);
const t = cli(['sweep'], { env });
ok(/next not before/.test(t.out), 'CLI: hub sweep says when it may run again');

done();
