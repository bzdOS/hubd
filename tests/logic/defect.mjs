// defect.mjs \u2014 a defect closes with its class fixed (task 396). The owner's word: every bug is
// fixed by generalising its class of error and refactoring. Closing a task tagged as a defect asks
// for class, sites, the refactor of the code and of the tests (task 402), and guard in its ground, on every path that closes; force goes past
// it, and the bypass is a journal line of its own and an audit finding.
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, core, done } from './_h.mjs';
import { defectFields, looksLikeDefect, isDefectTask } from '../../hub/lib/defect.mjs';

const H = mktmp();
core.setHubBase(H); core.ensureHubDirs();
const env = { HUBD_DIR: H, HUBD_TEAM_DIR: H };
const err = (f) => { try { f(); return null; } catch (e) { return e; } };
const st = (id) => core.runTaskGet({ id }).task;
const bug = (text = 'the chat list shows rooms the hub does not have', tags = ['defect']) =>
  core.runTaskAdd({ project: 'app', text, tags, by: 'app-head' }).task.id;
const SYMPTOM = 'filtered the stale rooms out of the list, checked on the client: 0 extra rooms';
const CLASS = 'class: the client keeps rooms the server no longer lists (a cache with no invalidation)\n' +
  'sites: 3 - room list, member list, read markers (grep -n cacheGet src/)\n' +
  'refactor code: 4f2a9c1 - every cache reads through one store with a server epoch\n' +
  'refactor tests: the cache specs share one fixture that bumps the epoch, instead of one test per screen\n' +
  'guard: tests/cache_epoch.rs red on a cache read that skips the epoch';

// the fields
{
  const f = defectFields(CLASS);
  ok(!f.missing.length && /cache with no invalidation/.test(f.found.class) && /one fixture/.test(f.found['refactor-tests']), `fields: all five read from lines (${f.missing})`);
  ok(!defectFields(CLASS.replace('4f2a9c1', 'soon')).found['refactor-code'], 'fields: the code refactor names a commit or a branch');
  const one = defectFields(CLASS.replace('refactor code:', 'refactor:').replace(/refactor tests:[^\n]*\n/, ''));
  ok(one.missing.join() === 'refactor-code,refactor-tests', `fields: one "refactor:" line no longer does, both are missing (${one.missing})`);
  const RF = '\u0440\u0435\u0444\u0430\u043a\u0442\u043e\u0440\u0438\u043d\u0433';
  const ru = defectFields(`\u043a\u043b\u0430\u0441\u0441: x y z; \u043c\u0435\u0441\u0442\u0430: 2, a.mjs b.mjs; ${RF} \u043a\u043e\u0434\u0430: task/cache-epoch; ${RF} \u0442\u0435\u0441\u0442\u043e\u0432: one fixture; \u0441\u0442\u0440\u0430\u0436: t.mjs`);
  ok(!ru.missing.length, `fields: the Russian labels read, ;-separated too (${ru.missing})`);
  ok(isDefectTask({ tags: ['visible-defect'] }) && isDefectTask({ tags: ['bug'] }) && !isDefectTask({ tags: ['defect-candidate'] }) && !isDefectTask({ tags: ['debug-build'] }),
    'a defect is its tag: defect, bug, <word>-defect; not defect-candidate, not debug-*');
  // the form given back as its own answer (28.12: six reports in ten minutes)
  const form = defectFields('class: the mechanism, not the symptom; sites: how many found, and where; refactor-code: task/x commit or branch after which the code cannot repeat it; ' +
    'refactor-tests: the tests refactored for the class, not one case added; guard: the test or check that goes red on a new instance');
  ok(form.missing.length === 5, `fields: the words of the form itself are no ground (missing ${form.missing})`);
  const dressed = defectFields('class: the wake mechanism, not the symptom; guard: the exit check that goes red on a new instance');
  ok(!dressed.found.class && !dressed.found.guard, 'fields: nor is the form with a noun of the task put in');
}

// task update / CLI done
{
  const t1 = bug();
  const e = err(() => core.runTaskUpdate({ id: t1, status: 'done', why: SYMPTOM, by: 'app-head' }));
  ok(e && e.code === 'defect-ground' && /class, sites, refactor-code, refactor-tests, guard/.test(e.message) && st(t1).status === 'open',
    `a defect without the fields is not closed (${e && e.message.slice(0, 80)})`);
  ok(e && !/force/i.test(e.message) && /"guard: </.test(e.message),
    'the refusal names what is missing and the five lines, and does not hand the caller the bypass (no "force" in it)');
  const e1 = err(() => core.runTaskUpdate({ id: t1, status: 'done', why: SYMPTOM + '\n' + CLASS.replace('refactor code:', 'refactor:').replace(/refactor tests:[^\n]*\n/, ''), by: 'app-head' }));
  ok(e1 && /Missing: refactor-code, refactor-tests/.test(e1.message) && /no longer does/.test(e1.message) && st(t1).status === 'open',
    `a single refactor: line is refused, by the fields' names (${e1 && e1.message.slice(-200)})`);
  ok(!err(() => core.runTaskUpdate({ id: t1, status: 'done', why: SYMPTOM + '\n' + CLASS, by: 'app-head' })) && st(t1).status === 'done', 'with both refactors it closes');
  const t2 = bug();
  const c = cli(['task', 'done', t2, '--why', SYMPTOM, '--by', 'app-head'], { env });
  ok(c.code !== 0 && st(t2).status === 'open' && /is a defect/.test(c.out + c.err), 'CLI: hub task done refuses it the same');
  ok(!/force/i.test(c.out + c.err), 'CLI: the refusal does not offer --force either');
  const t3 = core.runTaskAdd({ project: 'app', text: 'add a dark theme', by: 'app-head' }).task.id;
  ok(!err(() => core.runTaskUpdate({ id: t3, status: 'done', why: SYMPTOM, by: 'app-head' })), 'a task that is no defect closes as before');
}

// force: goes through, journaled apart, in the audit
{
  const t4 = bug();
  const r = core.runTaskUpdate({ id: t4, status: 'done', why: SYMPTOM, by: 'app-head', force: true });
  ok(r.ok && st(t4).status === 'done' && r.defectBypass.length === 5, 'force closes it and says what was missing');
  const log = JSON.parse(cli(['log', '-n', '20', '--json'], { env }).out || '[]');
  ok(log.some(x => x.bypass === 'defect-ground' && x.text.includes(`#${t4}`)), 'the bypass is a journal line of its own');
  const c = cli(['task', 'done', bug(), '--why', SYMPTOM, '--force', '--by', 'app-head'], { env });
  ok(c.code === 0 && /journaled as a bypass/.test(c.out + c.err), 'CLI: --force says it was a bypass');
  const au = core.runAudit({ defectSince: '2000-01-01T00:00:00Z', defectTwoSince: '2000-01-01T00:00:00Z' });
  const by = (id) => au.findings.filter(f => f.id === id);
  ok(by("defect-bypass").some(f => f.task === t4) && !by("defect-closed-bare").length, `audit: a forced close is listed as a bypass, low, not as a bare close ${JSON.stringify(by("defect-closed-bare").map(f => [f.what, st(f.task).why]))}`);
  ok(au.numbers.defects.closed >= 3 && au.numbers.defects.bypassed === 2 && au.numbers.defects.bare === 0, `audit numbers: ${JSON.stringify(au.numbers.defects)}`);
}

// a report's DONE: line
{
  const t5 = bug();
  const r = core.runReport({ project: 'app', by: 'app-head', text: `FACT: ${SYMPTOM}\nDONE: ${t5}` });
  ok(st(t5).status === 'open' && r.doneDefectBare && r.doneDefectBare[0].id === t5 && /is a defect/.test(r.doneDefectNote), 'DONE: in a report without the fields: open, and the report says why');
  ok(!/force/i.test(r.doneDefectNote) && r.doneDefectNote.includes('class: <the mechanism'),
    'the report\'s note for it lists the five lines and does not offer force');
  core.runReport({ project: 'app', by: 'app-head', text: `FACT: ${SYMPTOM}\n${CLASS}\nDONE: ${t5}` });
  ok(st(t5).status === 'done', 'DONE: with the fields as lines of the report: closed');
}

// a close the guard never saw (an older server) is a high finding
{
  const t6 = bug();
  core.runTaskUpdate({ id: t6, tags: [], by: 'app-head' });
  core.runTaskUpdate({ id: t6, status: 'done', why: SYMPTOM, by: 'app-head' });
  core.runTaskUpdate({ id: t6, tags: ['defect'], by: 'app-head' });
  const f = core.runAudit({ defectSince: '2000-01-01T00:00:00Z', defectTwoSince: '2000-01-01T00:00:00Z' }).findings.find(x => x.id === 'defect-closed-bare' && x.task === t6);
  ok(f && f.severity === 'high' && /without class, sites, refactor-code, refactor-tests, guard/.test(f.what), `audit: a defect closed without the fields is a high finding (${f && f.what})`);
}

// the class of the bare close: a node that still runs an old hubd. What that code writes carries
// no author (a close, a text, an accept); the audit names the node, and an author-signed close is
// no such write
{
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const dir = path.dirname(core.taskEventFiles()[0]);
  fs.appendFileSync(path.join(dir, 'tasks.oldnode.events.jsonl'),
    JSON.stringify({ ts: now, node: 'oldnode', ev: 'add', id: 'oldnode-1', t: { id: 'oldnode-1', project: 'app', text: 'oldnode-0', status: 'open', created: now, by: 'app-p2', tags: [] } }) + '\n' +
    JSON.stringify({ ts: now, node: 'oldnode', ev: 'set', id: 'oldnode-1', keyed: 'origin', patch: { status: 'done', done: now } }) + '\n' +
    // a close written on oldnode of a task another node began: the writer is the log's node
    JSON.stringify({ ts: now, node: 'farnode', ev: 'set', id: 'farnode-7', keyed: 'origin', patch: { status: 'done', done: now } }) + '\n');
  const A = core.runAudit({ authoredSince: '2000-01-01T00:00:00Z' });
  const f = A.findings.filter(x => x.id === 'old-writer');
  ok(f.length === 1 && f[0].node === 'oldnode' && f[0].severity === 'high' && /#oldnode-1/.test(f[0].what) && /self-update/.test(f[0].fix) && A.numbers.oldWrites === 2 && /#farnode-7/.test(f[0].what),
    `audit: a close with no author names the node that runs an old hubd, and only that node (${JSON.stringify(f.map(x => x.what))})`);
}

// the guess: a warning at add, a lint candidate, silenced by not-defect
{
  const a = core.runTaskAdd({ project: 'app', text: 'the client crashes on sign-in', by: 'app-head' });
  ok((a.warnings || []).some(w => /reads like a defect/.test(w)), 'add: a text that reads like a bug, untagged, is warned');
  ok(!(core.runTaskAdd({ project: 'app', text: 'the client crashes on sign-in', tags: ['defect'], by: 'app-head' }).warnings || []).some(w => /reads like a defect/.test(w)), 'add: tagged, no warning');
  const lint = () => core.runLint({}).findings.filter(f => f.id === 'defect-untagged').map(f => f.task);
  ok(lint().includes(a.task.id), 'lint lists the untagged candidate');
  core.runTaskUpdate({ id: a.task.id, tags: ['not-defect'], by: 'app-head' });
  ok(!lint().includes(a.task.id), 'tagged not-defect, it is not listed again');
  ok(looksLikeDefect({ text: '\u041a\u043b\u0438\u0435\u043d\u0442 \u043f\u0430\u0434\u0430\u0435\u0442 \u043f\u0440\u0438 \u0432\u0445\u043e\u0434\u0435' }) && !looksLikeDefect({ text: 'add a dark theme' }), 'the guess reads Russian too');
}

// a close made under 396's rule, with one refactor: line, is not a finding of the later rule
{
  const t7 = bug();
  core.runTaskUpdate({ id: t7, status: 'done', why: SYMPTOM, by: 'app-head', force: true });
  const old = CLASS.replace('refactor code:', 'refactor:').replace(/refactor tests:[^\n]*\n/, '');
  ok(core.runAudit({ defectSince: '2000-01-01T00:00:00Z', defectTwoSince: '2100-01-01T00:00:00Z' }).findings.every(f => f.task !== t7 || f.id === 'defect-bypass') &&
     defectFields(old).missing.length === 2, 'audit: a close before the two refactors were asked is judged by the rule it was made under');
}

done();
