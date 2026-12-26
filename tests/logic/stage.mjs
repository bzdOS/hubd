// stage.mjs — the stage of a task: written step by step by a gate, by id or branch, on a hub of its
// own; a step about another commit is ignored, and closing the task drops the stage and the stop.
import { ok, mktmp, cli, done, core } from './_h.mjs';

const hub = mktmp();
const env = { HUBD_DIR: hub, HUBD_TEAM_DIR: hub, HUBD_NODE: 'cedar' };
const run = (...argv) => cli(argv, { env });
const id = /[a-z]+-\d+/.exec(run('task', 'add', 'make the board tell', '-p', 'relay', '--by', 'relay-dev').out)[0];
const task = () => JSON.parse(run('task', 'get', id, '--json').out).task;
const step = (...argv) => JSON.parse(run('task', 'stage', ...argv, '--by', 'gate', '--json').out);
const A = 'a'.repeat(40), B = 'b'.repeat(40);

ok(step('--branch', 'task/none', '--at', 'review', '--sha', A).note === 'no open task holds branch task/none', 'a branch no task holds is said, not an error');
step(id, '--branch', 'task/board', '--at', 'review', '--sha', A);
ok(task().branch === 'task/board' && task().stage.at === 'review' && task().stage.sha === A, 'handing the branch in binds it and awaits review');
step('--branch', 'task/board', '--at', 'ci', '--state', 'queued', '--sha', A);
const since = task().stage.since;
step('--branch', 'task/board', '--at', 'ci', '--state', 'running', '--sha', A);
ok(task().stage.state === 'running' && task().stage.since === since, 'queued and running are one wait');
ok(/stands at/.test(step('--branch', 'task/board', '--at', 'merged', '--sha', B).tasks[0].ignored) && task().stage.at === 'ci', 'a step about another commit is ignored');
step('--branch', 'task/board', '--at', 'work', '--state', 'red', '--sha', A);
ok(task().stage.at === 'work' && task().stage.state === 'red', 'a red build sends it back to work');
step('--branch', 'task/board', '--at', 'review', '--sha', B);
ok(task().stage.sha === B && !task().stage.state, 'a new commit drops the old result');
step(id, '--waits', 'which colour');
ok(task().waits.what === 'which colour' && task().stage.at === 'review', 'a stop on the owner keeps the stage');
step(id, '--answered');
ok(!task().waits && task().stage.at === 'review', 'the answer lifts it');
step(id, '--waits', 'which colour');
ok(run('task', 'stage', id, '--at', 'sold', '--by', 'gate').code !== 0, 'an unknown stage is refused');
run('task', 'update', id, '--status', 'done', '--why', 'the board shows it, seen', '--by', 'relay-dev');
ok(!task().stage && !task().waits && task().branch === 'task/board', 'closing drops the stage and the stop');
ok(/no open task/.test(run('task', 'stage', id, '--at', 'review', '--by', 'gate').out), 'a closed task takes no step');
ok(typeof core.nextStage === 'function' && core.nextStage(null, { at: 'work' }, 't').stage === null, 'back to work without a mark is no stage');
done();
