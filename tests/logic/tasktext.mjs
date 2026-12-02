// tasktext.mjs — the text of a task is its requirement: only its author, its project's head or the
// owner replace it; anyone else appends with the old text kept whole. A role marking progress
// replaced three requirements in one evening, an acceptance among them.
import { ok, mktmp, cli, core, done } from './_h.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const role = (slug, attrs) => core.runResourceSet({ slug, type: 'role', attrs, by: 'owner' });
role('app-head', { rank: 'head', project: 'app', status: 'live' });
role('app-dev', { rank: 'worker', project: 'app', head: '[[app-head]]' });
role('fleet-desk', { rank: 'fleet' });
const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
const req = 'E2E: a message sent from the phone decrypts on the desktop; acceptance: the stand test passes';
const t = core.runTaskAdd({ project: 'app', text: req, assignee: 'app-dev', by: 'app-dev' }).task;

const m = err(() => core.runTaskUpdate({ id: t.id, text: 'in progress: picked up by the desk', by: 'fleet-desk' }));
ok(/is its requirement: replacing it is app-dev's, or the head's of app \(app-head\), not fleet-desk's/.test(m) && /hub_report/.test(m),
  `someone else replacing the text is refused, and told where progress goes (${m.slice(0, 80)})`);
ok(core.runTaskGet({ id: t.id }).task.text === req, 'and the requirement is untouched');

ok(!err(() => core.runTaskUpdate({ id: t.id, text: req + '\n\nNote: the desktop half is on branch e2e-desktop', by: 'fleet-desk' })),
  'appending with the old text kept whole goes through');
ok(!err(() => core.runTaskUpdate({ id: t.id, text: req + ' (author edit)', by: 'app-dev-k3x9' })), "the author's own edit goes through, under a session suffix too");
ok(!err(() => core.runTaskUpdate({ id: t.id, text: 'E2E rewritten by the head', by: 'app-head' })), "the project head's edit goes through");

const c = cli(['task', 'update', t.id, '--text', 'replaced from the CLI', '--by', 'fleet-desk'], { env: { HUBD_DIR: H, HUBD_TEAM_DIR: H } });
ok(c.code !== 0 && /is its requirement/.test(c.out), 'CLI: the same refusal');

// a hub with no role cards is left as it was
const S = mktmp(); core.setHubBase(S); core.ensureHubDirs();
const s = core.runTaskAdd({ project: 'solo', text: 'write the readme first', by: 'dev-a' }).task;
ok(!err(() => core.runTaskUpdate({ id: s.id, text: 'write the readme and the license', by: 'dev-b' })), 'no role cards: anyone edits, as before');

done();
