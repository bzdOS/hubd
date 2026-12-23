// base.mjs — moving the hub's base: the paths follow, and what was remembered about the old hub
// is dropped.
import fs from 'node:fs';
import path from 'node:path';
import { REPO, ok, mktmp, done, core } from './_h.mjs';

const env = await import(path.join(REPO, 'hub/lib/base/env.mjs'));
let moved = 0;
env.onBaseChange(() => { moved++; });

const A = mktmp(), B = mktmp();
core.setHubBase(A); core.ensureHubDirs();
ok(moved === 1, 'setHubBase tells the modules that asked');
ok(core.HUB === A && core.TASKS === path.join(A, 'tasks.json') && env.PROJ === path.join(A, 'projects'),
  'the paths under the base follow it, through the facade and from base/env');

core.runTaskAdd({ project: 'pa', text: 'only in the first hub', by: 'alice' });
core.journalAppend({ ts: core.now(), project: 'pa', agent: 'alice', kind: 'note', text: 'only in the first hub' });
const inA = core.runTaskList({ status: 'all' }).tasks.length, lastA = core.lastJournalByProject();
core.setHubBase(B); core.ensureHubDirs();
const inB = core.runTaskList({ status: 'all' }).tasks.length, lastB = core.lastJournalByProject();
ok(inA === 1 && inB === 0, `the task list of the old hub is not answered for the new one (${inA}, then ${inB})`);
const names = (m) => [...(m instanceof Map ? m.keys() : Object.keys(m))].join();
ok(names(lastA) === 'pa' && names(lastB) === '', `the journal index starts over with the base (${names(lastA)}, then "${names(lastB)}")`);

// The index is checked against a file's name, size and time only, so two hubs whose journals agree
// in those are told apart by the reset alone.
const C = mktmp(), D = mktmp(), stamp = new Date('2026-01-01T00:00:00Z');
for (const [hub, project] of [[C, 'pc'], [D, 'pd']]) {
  const file = path.join(hub, 'journal.cedar.jsonl');
  fs.writeFileSync(file, JSON.stringify({ ts: '2026-01-01 00:00', project, agent: 'alice', kind: 'note', text: 'x' }) + '\n');
  fs.utimesSync(file, stamp, stamp);
}
core.setHubBase(C);
const lastC = names(core.lastJournalByProject());
core.setHubBase(D);
const lastD = names(core.lastJournalByProject());
ok(lastC === 'pc' && lastD === 'pd', `a journal of the same name, size and time is read again in the new hub (${lastC}, then ${lastD})`);

done();
