// defect.mjs \u2014 a defect closes with its class fixed (task 396). The owner's word: every bug is
// fixed by generalising its class of error and refactoring. Closing a task tagged as a defect asks
// for class, sites, refactor and guard in its ground, on every path that closes; force goes past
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
  'refactor: 4f2a9c1 - every cache reads through one store with a server epoch\n' +
  'guard: tests/cache_epoch.rs red on a cache read that skips the epoch';

// the fields
{
  const f = defectFields(CLASS);
  ok(!f.missing.length && /cache with no invalidation/.test(f.found.class), `fields: all four read from lines (${f.missing})`);
  ok(!defectFields(CLASS.replace('4f2a9c1', 'soon')).found.refactor, 'fields: a refactor names a commit or a branch');
  const ru = defectFields('\u043a\u043b\u0430\u0441\u0441: x y z; \u043c\u0435\u0441\u0442\u0430: 2, a.mjs b.mjs; \u0440\u0435\u0444\u0430\u043a\u0442\u043e\u0440\u0438\u043d\u0433: task/cache-epoch; \u0441\u0442\u0440\u0430\u0436: t.mjs');
  ok(!ru.missing.length, `fields: the Russian labels read, ;-separated too (${ru.missing})`);
  ok(isDefectTask({ tags: ['visible-defect'] }) && isDefectTask({ tags: ['bug'] }) && !isDefectTask({ tags: ['defect-candidate'] }) && !isDefectTask({ tags: ['debug-build'] }),
    'a defect is its tag: defect, bug, <word>-defect; not defect-candidate, not debug-*');
}

// task update / CLI done
{
  const t1 = bug();
  const e = err(() => core.runTaskUpdate({ id: t1, status: 'done', why: SYMPTOM, by: 'app-head' }));
  ok(e && e.code === 'defect-ground' && /class, sites, refactor, guard/.test(e.message) && st(t1).status === 'open',
    `a defect without the fields is not closed (${e && e.message.slice(0, 80)})`);
  ok(!err(() => core.runTaskUpdate({ id: t1, status: 'done', why: SYMPTOM + '\n' + CLASS, by: 'app-head' })) && st(t1).status === 'done', 'with the fields it closes');
  const t2 = bug();
  const c = cli(['task', 'done', t2, '--why', SYMPTOM, '--by', 'app-head'], { env });
  ok(c.code !== 0 && st(t2).status === 'open' && /is a defect/.test(c.out + c.err), 'CLI: hub task done refuses it the same');
  const t3 = core.runTaskAdd({ project: 'app', text: 'add a dark theme', by: 'app-head' }).task.id;
  ok(!err(() => core.runTaskUpdate({ id: t3, status: 'done', why: SYMPTOM, by: 'app-head' })), 'a task that is no defect closes as before');
}

// force: goes through, journaled apart, in the audit
{
  const t4 = bug();
  const r = core.runTaskUpdate({ id: t4, status: 'done', why: SYMPTOM, by: 'app-head', force: true });
  ok(r.ok && st(t4).status === 'done' && r.defectBypass.length === 4, 'force closes it and says what was missing');
  const log = JSON.parse(cli(['log', '-n', '20', '--json'], { env }).out || '[]');
  ok(log.some(x => x.bypass === 'defect-ground' && x.text.includes(`#${t4}`)), 'the bypass is a journal line of its own');
  const c = cli(['task', 'done', bug(), '--why', SYMPTOM, '--force', '--by', 'app-head'], { env });
  ok(c.code === 0 && /journaled as a bypass/.test(c.out + c.err), 'CLI: --force says it was a bypass');
  const au = core.runAudit({ defectSince: '2000-01-01T00:00:00Z' });
  const by = (id) => au.findings.filter(f => f.id === id);
  ok(by("defect-bypass").some(f => f.task === t4) && !by("defect-closed-bare").length, `audit: a forced close is listed as a bypass, low, not as a bare close ${JSON.stringify(by("defect-closed-bare").map(f => [f.what, st(f.task).why]))}`);
  ok(au.numbers.defects.closed >= 3 && au.numbers.defects.bypassed === 2 && au.numbers.defects.bare === 0, `audit numbers: ${JSON.stringify(au.numbers.defects)}`);
}

// a report's DONE: line
{
  const t5 = bug();
  const r = core.runReport({ project: 'app', by: 'app-head', text: `FACT: ${SYMPTOM}\nDONE: ${t5}` });
  ok(st(t5).status === 'open' && r.doneDefectBare && r.doneDefectBare[0].id === t5 && /is a defect/.test(r.doneDefectNote), 'DONE: in a report without the fields: open, and the report says why');
  core.runReport({ project: 'app', by: 'app-head', text: `FACT: ${SYMPTOM}\n${CLASS}\nDONE: ${t5}` });
  ok(st(t5).status === 'done', 'DONE: with the fields as lines of the report: closed');
}

// a close the guard never saw (an older server) is a high finding
{
  const t6 = bug();
  core.runTaskUpdate({ id: t6, tags: [], by: 'app-head' });
  core.runTaskUpdate({ id: t6, status: 'done', why: SYMPTOM, by: 'app-head' });
  core.runTaskUpdate({ id: t6, tags: ['defect'], by: 'app-head' });
  const f = core.runAudit({ defectSince: '2000-01-01T00:00:00Z' }).findings.find(x => x.id === 'defect-closed-bare' && x.task === t6);
  ok(f && f.severity === 'high' && /without class, sites, refactor, guard/.test(f.what), `audit: a defect closed without the fields is a high finding (${f && f.what})`);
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

done();
