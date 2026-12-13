// tasktext.mjs — the text of a task is its requirement: only its author, its project's head or the
// owner, or a fleet-rank role (the orchestrator, owner 13.12 «меняй сам») replace it; anyone else appends with the old text kept whole. A role marking progress
// replaced three requirements in one evening, an acceptance among them.
import { ok, mktmp, cli, core, done } from './_h.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const role = (slug, attrs) => core.runResourceSet({ slug, type: 'role', attrs, by: 'owner' });
role('app-head', { rank: 'head', project: 'app', status: 'live' });
role('app-dev', { rank: 'worker', project: 'app', head: '[[app-head]]' });
role('fleet-desk', { rank: 'fleet' });
role('ops-dev', { rank: 'worker', project: 'ops' });
const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
const req = 'E2E: a message sent from the phone decrypts on the desktop; acceptance: the stand test passes';
const t = core.runTaskAdd({ project: 'app', text: req, assignee: 'app-dev', by: 'app-dev' }).task;

const m = err(() => core.runTaskUpdate({ id: t.id, text: 'in progress: picked up by ops', by: 'ops-dev', replace: true }));
ok(/is its requirement: replacing it is app-dev's, or the head's of app \(app-head\), not ops-dev's/.test(m) && /hub_report/.test(m),
  `someone else replacing the text is refused, and told where progress goes (${m.slice(0, 80)})`);
ok(core.runTaskGet({ id: t.id }).task.text === req, 'and the requirement is untouched');

ok(!err(() => core.runTaskUpdate({ id: t.id, text: req + '\n\nNote: the desktop half is on branch e2e-desktop', by: 'ops-dev' })),
  'appending with the old text kept whole goes through');
ok(!err(() => core.runTaskUpdate({ id: t.id, text: req + ' (author edit)', by: 'app-dev-k3x9', replace: true })), "the author's own edit goes through, under a session suffix too");
ok(!err(() => core.runTaskUpdate({ id: t.id, text: 'E2E rewritten by the head', by: 'app-head', replace: true })), "the project head's edit goes through");
ok(!err(() => core.runTaskUpdate({ id: t.id, text: 'E2E rewritten by the fleet orchestrator', by: 'fleet-desk', replace: true })) &&
  core.runTaskGet({ id: t.id }).task.text === 'E2E rewritten by the fleet orchestrator', "a fleet-rank role's replacement goes through");

const c = cli(['task', 'update', t.id, '--text', 'replaced from the CLI', '--replace', '--by', 'ops-dev'], { env: { HUBD_DIR: H, HUBD_TEAM_DIR: H } });
ok(c.code !== 0 && /is its requirement/.test(c.out), 'CLI: the same refusal');

// a hub with no role cards is left as it was
const S = mktmp(); core.setHubBase(S); core.ensureHubDirs();
const s = core.runTaskAdd({ project: 'solo', text: 'write the readme first', by: 'dev-a' }).task;
ok(!err(() => core.runTaskUpdate({ id: s.id, text: 'write the readme and the license', by: 'dev-b', replace: true })), 'no role cards: anyone edits, as before');

// ── a text that does not continue the old one is a replacement: said by name, and the old text kept ──
// A head meaning to add a decision replaced the requirement with it, and believed the original lost.
{
  const R = mktmp(); core.setHubBase(R); core.ensureHubDirs();
  const plan = 'Move the build to the new runner; fallback plan: keep the old runner for a week';
  const r = core.runTaskAdd({ project: 'ship', text: plan, by: 'ship-head' }).task;
  const m2 = err(() => core.runTaskUpdate({ id: r.id, text: 'Decision: the new runner, from Monday', by: 'ship-head' }));
  ok(/does not continue the old one/.test(m2) && /replace: true/.test(m2) && core.runTaskGet({ id: r.id }).task.text === plan,
    `a replacement without replace: true is refused, even for the author, and the text is untouched (${m2.slice(0, 70)})`);
  ok(!err(() => core.runTaskUpdate({ id: r.id, text: plan + '\n\nDecision: the new runner, from Monday', by: 'ship-head' })) &&
    !core.runTaskGet({ id: r.id }).task.previousText, 'appending after the old text goes through and keeps no copy: nothing was lost');
  const before = core.runTaskGet({ id: r.id }).task.text;
  ok(!err(() => core.runTaskUpdate({ id: r.id, text: 'Rewritten: the new runner only', by: 'ship-head', replace: true })), 'a replacement said by name goes through');
  const g = core.runTaskGet({ id: r.id }).task;
  ok(g.text === 'Rewritten: the new runner only' && g.previousText === before, 'and hub_task_get gives the text it replaced as previousText');
  const c2 = cli(['task', 'get', r.id], { env: { HUBD_DIR: R, HUBD_TEAM_DIR: R } });
  ok(/text before the last replacement:/.test(c2.out) && /fallback plan/.test(c2.out), 'CLI: task get prints the replaced text');
  const c3 = cli(['task', 'update', r.id, '--text', 'another one', '--by', 'ship-head'], { env: { HUBD_DIR: R, HUBD_TEAM_DIR: R } });
  ok(c3.code !== 0 && /--replace/.test(c3.out), 'CLI: a replacement without --replace is refused and names the flag');
}

done();
