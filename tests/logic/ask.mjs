// ask.mjs — a question to a person as a field of the task: the task is not ready while it stands, the
// plan names it, the chat of the project gets it once, and the answer reaches whoever holds the task.
import { ok, mktmp, cli, done } from './_h.mjs';

const hub = mktmp();
const env = { HUBD_DIR: hub, HUBD_TEAM_DIR: hub, HUBD_NODE: 'cedar' };
const run = (...argv) => cli(argv, { env });
const add = (text, ...more) => /[a-z]+-\d+/.exec(run('task', 'add', text, '-p', 'relay', '--by', 'relay-lead', ...more).out)[0];
const list = (role) => run('queue', 'list', role, '--pending').out;
const plan = () => run('plan', 'relay').out;

const card = add('Free the card reader', '--assignee', 'relay-dev');
const next = add('Read the cards', '--needs', card);
ok(new RegExp(`READY NOW \\(1\\):.*\\s+#${card}`).test(plan()), 'before the question the task is ready');

const q = 'May the reader be off for an hour?';
ok(run('task', 'ask', card, q, '--by', 'relay-lead').code === 0, 'the question is taken');
ok(plan().includes(`WAITS FOR A PERSON: #${card} ${q}`) && /READY NOW \(0\)/.test(plan()), 'the plan names the question first and has no such task ready');
ok(plan().includes(`#${next} ← waiting on #${card}`), 'the task keeps its place in the graph');
ok(/wait for a person's answer/.test(run('now').out) && run('agenda').out.includes(`WAITS FOR A PERSON: #${card}`), 'now and agenda say it too');
ok(run('task', 'get', card).out.includes(`asks a person: ${q}`), 'the task shows its question');
ok(list('relay').includes(q), 'the chat of the project has the question');
run('task', 'ask', card, q, '--by', 'relay-lead');
ok(list('relay').split(`? ${q}`).length === 2, 'the same question is not sent twice');

ok(run('task', 'answer', card, 'Yes, after six', '--by', 'maria').code === 0, 'the answer is taken');
ok(new RegExp(`READY NOW \\(1\\):.*\\s+#${card}`).test(plan()) && !plan().includes('WAITS FOR A PERSON'), 'the task is ready again');
ok(list('relay-dev').includes('Yes, after six') && list('relay-lead').includes('Yes, after six'), 'its holder and the one who asked are told');
ok(run('log', 'relay').out.includes('Yes, after six'), 'the journal keeps the answer');
ok(run('task', 'answer', card, 'again', '--by', 'maria').code !== 0, 'a task that asks nothing takes no answer');
ok(run('task', 'ask', next, ' ', '--by', 'relay-lead').code !== 0, 'an empty question is refused');
run('task', 'done', next, '--why', 'read, all of them', '--by', 'relay-dev');
ok(run('task', 'ask', next, 'why?', '--by', 'relay-lead').code !== 0, 'a closed task asks nothing');
done();
