// prep.mjs — a task made ready for a plain executor: the shape of a prep, where it stands given the
// lessons that came after it, the list a strong role goes over, and what the hub does with it
// (who may write it, the dossier, prepared work first in what a role is handed).
import { ok, mktmp, cli, core, done, REPO } from './_h.mjs';
import path from 'node:path';
const P = await import(path.join(REPO, 'hub/lib/prep.mjs'));
const err = (f) => { try { f(); return ''; } catch (e) { return e.message; } };

// ── the shape ──
const good = { steps: ['add the field to the model', 'write it in the store'], files: ['lib/a.dart'], traps: ['the cache is rebuilt on start'], check: 'dart test test/a_test.dart' };
ok(JSON.stringify(P.checkPrep(good)) === JSON.stringify(good), 'shape: a well-formed prep passes as written');
ok(P.checkPrep({ steps: '  one   step ', check: 'make t' }).steps[0] === 'one step', 'shape: one step as a string, spaces folded');
for (const [name, a, re] of [
  ['no steps', { check: 'make t' }, /steps required/],
  ['eight steps', { steps: Array(8).fill('do it'), check: 'make t' }, /8 steps, 7 at most.*cut it/],
  ['a step of a paragraph', { steps: ['x'.repeat(301)], check: 'make t' }, /step 1 is 301 characters/],
  ['no check', { steps: ['do it'] }, /check required/],
  ['an absolute file', { steps: ['do it'], check: 'make t', files: ['/srv/app/lib/a.dart'] }, /not a path inside the repository/],
  ['a file above the root', { steps: ['do it'], check: 'make t', files: ['../a.dart'] }, /not a path inside the repository/],
  ['seven traps', { steps: ['do it'], check: 'make t', traps: Array(7).fill('t') }, /7 traps, 6 at most/],
]) ok(re.test(err(() => P.checkPrep(a))), `shape: ${name} is refused`);

// ── where a prep stands ──
const text = 'Ship the export';
const prep = { ...good, by: 'head', ts: '2026-01-10 10:00', mark: P.textMark(text) };
const T = (over = {}) => ({ id: 'c-1', status: 'open', text, prep, ...over });
const L = (ts, by, cls, result = 'partial') => ({ ts, by, outcome_class: cls, result, learned: 'l ' + cls, trigger: 'turn' });
const STATES = [
  ['no prep', T({ prep: undefined }), [], 'none'],
  ['a prep and no lessons', T(), [], 'fresh'],
  ['the text changed', T({ text: text + ' as CSV' }), [], 'stale'],
  ['trailing space is not a change', T({ text: text + '\n' }), [], 'fresh'],
  ['a lesson before the prep', T(), [L('2026-01-09 09:00', 'dev', 'path')], 'fresh'],
  ['a turn ended on the dispatch', T(), [L('2026-01-10 11:00', 'dev', 'unclear-dispatch')], 'returned'],
  ['a turn ended on permissions', T(), [L('2026-01-10 11:00', 'dev', 'permissions')], 'returned'],
  ['a turn ended on the environment', T(), [L('2026-01-10 11:00', 'dev', 'environment')], 'fresh'],
  ["the author's own turn does not return it", T(), [L('2026-01-10 11:00', 'head', 'path')], 'fresh'],
  ['twelve turns and still open', T(), Array.from({ length: 12 }, (_, i) => L(`2026-01-11 ${10 + i}:00`, 'dev', 'none')), 'big'],
  ['twelve turns and closed', T({ status: 'done' }), Array.from({ length: 12 }, (_, i) => L(`2026-01-11 ${10 + i}:00`, 'dev', 'none')), 'fresh'],
  ['kept after the text changed', T({ text: 'new', prep: { ...prep, kept: { why: 'delivered', by: 'head', ts: '2026-01-11 10:00', mark: P.textMark('new') } } }), [L('2026-01-10 11:00', 'dev', 'path')], 'kept'],
  ['kept without a prep', T({ prep: { kept: { why: 'the path is not chosen yet', by: 'head', ts: '2026-01-11 10:00', mark: P.textMark(text) } } }), [], 'kept'],
  ['the text changed after keeping', T({ text: 'newer', prep: { ...prep, kept: { why: 'delivered', by: 'head', ts: '2026-01-11 10:00', mark: P.textMark(text) } } }), [], 'stale'],
  ['a turn stopped by the dispatch after keeping', T({ prep: { ...prep, kept: { why: 'delivered', by: 'head', ts: '2026-01-11 10:00', mark: P.textMark(text) } } }), [L('2026-01-12 10:00', 'dev', 'path')], 'returned'],
  ['returned wins over big', T(), [...Array.from({ length: 12 }, (_, i) => L(`2026-01-11 ${10 + i}:00`, 'dev', 'none')), L('2026-01-12 10:00', 'dev', 'path')], 'returned'],
];
for (const [name, t, retros, want] of STATES) { const got = P.prepState(t, retros).state; ok(got === want, `state: ${name} → ${want}` + (got === want ? '' : ` (got ${got})`)); }
const back = P.prepState(T(), [L('2026-01-10 11:00', 'dev', 'path'), L('2026-01-10 12:00', 'dev2', 'permissions')]);
ok(back.returns === 2 && back.facts.length === 2 && back.facts[1].by === 'dev2' && back.facts[1].class === 'permissions', 'state: a returned prep carries what the turns hit');

// ── the list ──
{
  const tasks = [
    { id: 'a', status: 'open', text: 'untouched' },
    { id: 'b', status: 'open', text, prep },
    { id: 'c', status: 'open', text, prep, assignee: 'dev' },
    { id: 'd', status: 'open', text: 'moved on', prep },
    { id: 'e', status: 'open', text: 'stumbled' },
    { id: 'f', status: 'open', text, prep },
  ];
  const R = { c: [L('2026-01-10 11:00', 'dev', 'path')], e: [L('2026-01-10 11:00', 'dev', 'unclear-dispatch'), L('2026-01-01 11:00', 'dev', 'path')],
    f: Array.from({ length: 12 }, (_, i) => L(`2026-01-11 ${10 + i}:00`, 'dev', 'none')) };
  const q = P.prepQueue(tasks, (id) => R[id] || [], { sinceTs: '2026-01-05 00:00', isWorker: (w) => w === 'dev' });
  ok(q.rows.map(r => r.id).join('') === 'cfdea', `list: returned, outgrown, stale, then unprepared with the stumbled one first (${q.rows.map(r => r.id).join('')})`);
  ok(JSON.stringify(q.counts) === JSON.stringify({ fresh: 1, kept: 0, none: 2, stale: 1, returned: 1, big: 1 }), 'list: counts by state, the fresh one counted and not listed');
  const e = q.rows.find(r => r.id === 'e');
  ok(e.turns === 1 && e.returns === 1, 'list: an unprepared task is judged by its turns inside the window only');
  ok(q.rows[0].forWorker === true && /prepare it again/.test(q.rows[0].reason) && /cut it into parts/.test(q.rows[1].reason), 'list: each row says what to do');
  const fx = P.prepEffect(tasks, (id) => R[id] || [], { sinceTs: '2026-01-05 00:00' });
  ok(fx.prepared.turns === 13 && fx.prepared.returns === 1 && fx.prepared.tasks === 2 && fx.unprepared.turns === 1 && fx.unprepared.returns === 1,
    `effect: turns under a prep and without one are counted apart (${JSON.stringify(fx.prepared)})`);
}

// ── in the hub ──
const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const role = (slug, attrs) => core.runResourceSet({ slug, type: 'role', attrs, by: 'owner' });
role('app-head', { rank: 'head', project: 'app', status: 'live' });
role('app-dev', { rank: 'worker', project: 'app', head: '[[app-head]]' });
role('fleet-desk', { rank: 'fleet' });
const add = (text, o = {}) => core.runTaskAdd({ project: 'app', text, by: 'app-head', assignee: 'app-dev', ...o }).task;
const t1 = add('Export the room list as CSV from the settings page');
const t2 = add('Show the unread counter on the room tile');
const waits = add('Publish the export', { depends_on: [t1.id] });
const epic = add('Everything about exports', { tags: ['epic'] });

ok(/is its head's to rule on \(app-head\)/.test(err(() => core.runTaskPrep({ id: t2.id, ...good, by: 'app-dev' }))), 'hub: a worker writing a prep is refused, with the head named');
ok(/cannot fail/.test(err(() => core.runTaskPrep({ id: t2.id, ...good, check: 'echo ok', by: 'app-head' }))), 'hub: a check that cannot fail is refused');
ok(/exits 0 whatever came before/.test(err(() => core.runTaskPrep({ id: t2.id, ...good, check: 'dart test | tail -5', by: 'app-head' }))), 'hub: a check whose last stage hides the failure is refused');
ok(/pipefail is bash, and the check runs with sh -c/.test(err(() => core.runTaskPrep({ id: t2.id, ...good, check: 'set -o pipefail; dart test | grep -q passed', by: 'app-head' }))), 'hub: a check that needs bash is refused, since sh runs it');
ok(core.acceptBashOnly("bash -c 'set -o pipefail; make t | grep -q ok'") === null && core.acceptBashOnly('[[ -s out.md ]] && grep -q DONE out.md') === '[[ ]]' && core.acceptBashOnly('test -s out.md && grep -q "[[x]]" out.md') === null, 'hub: bash called by the check itself passes, [[ ]] as a command does not, [[ inside a pattern does');
ok(core.runTaskGet({ id: t2.id }).task.prep === undefined, 'hub: a refused prep leaves the task as it was');

let q = core.runPrep({ project: 'app' });
ok(q.startable === 2 && q.counts.none === 2 && q.rows.every(r => r.state === 'none'), `hub: the list holds what a worker can start, not the waiting task or the epic (${q.startable})`);
ok(core.runNext({ project: 'app', for: 'app-dev' }).task.id === t1.id, 'hub: with nothing prepared a role is handed the oldest task');

const w = core.runTaskPrep({ id: t2.id, ...good, by: 'app-head' });
ok(w.ok && w.was === 'none' && w.prep.n === 1 && w.prep.by === 'app-head' && w.prep.mark === P.textMark(t2.text), 'hub: the head prepares a task; the prep is signed and bound to the text');
const g = core.runTaskGet({ id: t2.id, dossier: true });
ok(g.prep.state === 'fresh' && g.task.prep.steps.length === 2, 'hub: the task carries its prep and says where it stands');
ok(g.dossier.sections.includes('prep') && /1\. add the field to the model/.test(g.dossier.text) && /check: dart test test\/a_test\.dart/.test(g.dossier.text) && /Go by the steps in order/.test(g.dossier.text),
  'hub: the dossier hands the steps and the check to whoever claims the task');
const n = core.runNext({ project: 'app', for: 'app-dev' });
ok(n.task.id === t2.id && n.prepared === true && / prepared/.test(n.why) && n.unprepared === 2, `hub: the prepared task is handed out before an older unprepared one (${n.why})`);
const high = add('The login is broken on start', { importance: 'high' });
ok(core.runNext({ project: 'app', for: 'app-dev' }).task.id === high.id, 'hub: urgency still rules — an unprepared high task goes before a prepared normal one');
q = core.runPrep({ project: 'app', stats: true });
ok(q.counts.fresh === 1 && q.counts.none === 2 && !q.rows.some(r => r.id === t2.id) && q.effect && q.effect.prepared.turns === 0, 'hub: a fresh prep leaves the list; stats come when asked');

ok(core.runTaskPrep({ id: t2.id, ...good, steps: ['one step now'], by: 'fleet-desk' }).prep.n === 2, 'hub: a fleet role writes it too, and a second prep replaces the first');
core.runTaskUpdate({ id: t2.id, text: 'Show the unread counter on the room tile and in the title', by: 'app-head', replace: true });
ok(core.runTaskGet({ id: t2.id }).prep.state === 'stale' && core.runPrep({ project: 'app' }).rows[0].id === t2.id, 'hub: editing the text makes the prep stale and puts the task at the top of the list');
ok(core.runNext({ project: 'app', for: 'app-dev', skipTags: ['epic'] }).prepared === false, 'hub: a stale prep does not put the task first');
core.runTaskUpdate({ id: t1.id, status: 'done', why: 'shipped in 1a2b3c4, exported and checked', by: 'app-head' });
ok(/is done: a prep is for work still to be done/.test(err(() => core.runTaskPrep({ id: t1.id, ...good, by: 'app-head' }))), 'hub: a closed task takes no prep');

// ── no new prep, said on the task ──
ok(/give it alone/.test(err(() => core.runTaskPrep({ id: t2.id, ...good, keep: 'delivered', by: 'app-head' }))), 'keep: refused together with steps');
ok(/is its head's to rule on/.test(err(() => core.runTaskPrep({ id: t2.id, keep: 'delivered', by: 'app-dev' }))), 'keep: the head\'s or a fleet role\'s, like a prep');
const k = core.runTaskPrep({ id: t2.id, keep: 'delivered, waiting for the merge', by: 'app-head' });
ok(k.was === 'stale' && k.prep.n === 2 && k.prep.steps.length === 1, 'keep: the prep the task had stays as written');
q = core.runPrep({ project: 'app' });
ok(q.counts.kept === 1 && q.counts.stale === 0 && !q.rows.some(r => r.id === t2.id), 'keep: a stale prep answered without a new one leaves the list');
ok(/no new prep, by app-head .*waiting for the merge/.test(core.runTaskGet({ id: t2.id, dossier: true }).dossier.text), 'keep: the task says why to whoever takes it');
core.runTaskUpdate({ id: t2.id, text: 'Show the unread counter in the title only', by: 'app-head', replace: true });
ok(core.runPrep({ project: 'app' }).rows[0].id === t2.id, 'keep: the next change of the text puts the task back');

// ── the CLI ──
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
const c1 = cli(['task', 'prep', high.id, '--step', 'read the token, then the session', '--step', 'restore the session', '--file', 'lib/auth.dart', '--check', 'dart test test/auth_test.dart', '--trap', 'the stand keeps old tokens', '--by', 'app-head'], { env });
ok(c1.code === 0 && /prepared #/.test(c1.out) && /1\. read the token, then the session/.test(c1.out) && /2\. restore the session/.test(c1.out), 'CLI: hub task prep keeps a step with a comma whole');
const c2 = cli(['task', 'get', high.id], { env });
ok(/prep by app-head/.test(c2.out) && /check: dart test test\/auth_test\.dart/.test(c2.out) && /trap: the stand keeps old tokens/.test(c2.out), 'CLI: hub task get prints the prep');
const c3 = cli(['now', 'app', '--for', 'app-dev'], { env });
ok(c3.code === 0 && /1\. read the token/.test(c3.out) && /prepared/.test(c3.out), 'CLI: hub now --for prints the prep with the task');
const c4 = cli(['prep', 'app', '--stats'], { env });
ok(c4.code === 0 && /1 prepared/.test(c4.out) && /STALE/.test(c4.out) && /unprepared: /.test(c4.out), `CLI: hub prep lists what to go over and the effect (${c4.out.split('\n')[0]})`);
const c6 = cli(['task', 'prep', t2.id, '--keep', 'waits for the design', '--by', 'app-head'], { env });
ok(c6.code === 0 && /^kept #/.test(c6.out) && /waits for the design/.test(c6.out), `CLI: hub task prep --keep records the reason (${c6.out.split('\n')[0]})`);
const c5 = cli(['task', 'prep', high.id, '--step', 'x', '--by', 'app-head'], { env });
ok(c5.code !== 0 && /check required/.test(c5.out), 'CLI: a prep with no check is refused');

done();
