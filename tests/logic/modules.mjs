// modules.mjs — the shape of the sources: no module over the size limit and no import cycle.
// A file that was already over the limit has its own ceiling, which may only come down: it leaves
// the list once it fits.
import fs from 'node:fs';
import path from 'node:path';
import { REPO, ok, done, sourceFiles } from './_h.mjs';
import { FAMILIES } from '../../hub/lib/cli/registry.mjs';

const LIMIT = 800;
const OVER = {};

const files = sourceFiles('hub');
const text = new Map(files.map((f) => [f, fs.readFileSync(path.join(REPO, f), 'utf8')]));
const lines = (f) => text.get(f).split('\n').length - 1;

for (const f of files) {
  const max = OVER[f] ?? LIMIT;
  if (lines(f) > max) ok(false, `${f}: ${lines(f)} lines, the limit is ${max}`);
}
ok(files.every((f) => lines(f) <= (OVER[f] ?? LIMIT)), `every module is within ${LIMIT} lines or its own ceiling`);
const stale = Object.keys(OVER).filter((f) => !text.has(f) || lines(f) <= LIMIT);
ok(!stale.length, 'no ceiling for a file that fits or is gone' + (stale.length ? ': ' + stale.join(', ') : ''));

// static imports and re-exports only: a dynamic import() is how a cycle is meant to be broken
const uses = new Map(files.map((f) => [f, [...text.get(f).matchAll(/^(?:import|export)\s(?:[^'";]*?\sfrom\s+)?'(\.[^']+)'/gm)]
  .map((m) => path.posix.join(path.posix.dirname(f), m[1])).filter((g) => text.has(g))]));
const state = new Map(), stack = [], cycles = [];
const visit = (f) => {
  state.set(f, 'open'); stack.push(f);
  for (const g of uses.get(f)) {
    if (state.get(g) === 'open') cycles.push([...stack.slice(stack.indexOf(g)), g].join(' -> '));
    else if (!state.has(g)) visit(g);
  }
  stack.pop(); state.set(f, 'closed');
};
for (const f of files) if (!state.has(f)) visit(f);
ok(!cycles.length, 'no import cycle' + (cycles.length ? ': ' + cycles.join('; ') : ''));

// A file written in place is emptied before it is written: on a full disk the old contents are
// gone. replaceFile, atomicWrite and appendWhole (base/fs) are the ways; what still calls fs
// directly is listed here with the number of calls and why losing a half-written one costs nothing.
const DIRECT = {
  'hub/lib/cli/live.mjs': [1, 'the freeze marker, where existing is the fact'],
  'hub/lib/cli/ops.mjs': [1, '--out, already written aside and renamed'],
  'hub/lib/absorb.mjs': [1, 'new files only, all removed if one fails'],
  'hub/lib/cardmerge.mjs': [1, 'scratch files in a temporary directory'],
  'hub/lib/demo.mjs': [1, 'a demo hub made from nothing'],
  'hub/lib/queue/send.mjs': [1, 'the id counter, recounted from the files'],
  'hub/lib/queue/wait.mjs': [4, 'an empty own file, the offset and the waiter marks, all made again'],
  'hub/lib/queue/gc.mjs': [2, 'fold writing new files'],
  'hub/lib/scaffold.mjs': [3, 'a new team directory'],
  'hub/lib/selfupdate.mjs': [3, 'an archive unpacked in a temporary directory'],
};
const wrong = [];
for (const f of files.filter((f) => f !== 'hub/lib/base/fs.mjs')) {
  const calls = (text.get(f).match(/\b(?:writeFileSync|appendFileSync)\b/g) || []).length;
  if (calls !== (DIRECT[f]?.[0] ?? 0)) wrong.push(`${f}: ${calls} direct write(s), ${DIRECT[f]?.[0] ?? 0} listed`);
}
wrong.push(...Object.keys(DIRECT).filter((f) => !text.has(f)).map((f) => `${f}: gone`));
ok(!wrong.length, 'every file is written through base/fs or is on the list' + (wrong.length ? ': ' + wrong.join('; ') : ''));

// A read that fails is not an empty answer. Hub files are read through the readers in base/fs, which
// say what they could not read; what calls fs itself is listed with the number of calls and why
// an error there may be handled differently.
const READS = {
  'hub/engine.mjs': [2, 'the package version, and the tenants listed for a sweep'],
  'hub/index.mjs': [1, 'the installed package version'],
  'hub/lib/base/env.mjs': [1, 'the package version'],
  'hub/lib/base/personal.mjs': [1, 'personal-paths list: absence means no personal paths, unreadable is an error'],
  'hub/lib/base/git.mjs': [7, 'files of a project repository'],
  'hub/lib/cardmerge.mjs': [1, 'the files git hands a merge driver'],
  'hub/lib/cli/cards.mjs': [1, 'resolve says which card it skipped'],
  'hub/lib/cli/journal.mjs': [2, 'stdin, and a file the caller names'],
  'hub/lib/cli/ops.mjs': [4, 'stdin, and files the caller names'],
  'hub/lib/cli/queue.mjs': [1, 'stdin'],
  'hub/lib/commons.mjs': [1, 'another program\'s config'],
  'hub/lib/core/cards-read.mjs': [1, 'a project directory'],
  'hub/lib/core/claims-store.mjs': [2, 'markers in project directories'],
  'hub/lib/core/env-checks.mjs': [2, 'prompts shipped with the package'],
  'hub/lib/core/env-sync.mjs': [2, 'the shipped text, and a protocol file about to be rewritten'],
  'hub/lib/core/journal-read.mjs': [1, 'a derived cache, rebuilt when unreadable'],
  'hub/lib/core/tasks-store.mjs': [1, 'a derived cache, rebuilt when unreadable'],
  'hub/lib/core/views-session.mjs': [1, 'files of a project directory'],
  'hub/lib/demo.mjs': [1, 'the directory a demo is made in, its error reported'],
  'hub/lib/doctor-logs.mjs': [4, 'doctor reports what is broken and goes on'],
  'hub/lib/doctor.mjs': [10, 'doctor reports what is broken and goes on'],
  'hub/lib/nodes.mjs': [1, 'reports the file it cannot read'],
  'hub/lib/prompts.mjs': [4, 'prompt files of the package'],
  'hub/lib/queue/files.mjs': [1, 'looking upward for a queue root'],
  'hub/lib/queue/gc.mjs': [1, 'a marker about to be removed, its error reported'],
  'hub/lib/reactions.mjs': [1, 'reports the file it cannot parse'],
  'hub/lib/scaffold.mjs': [2, 'a new team directory'],
  'hub/lib/selfupdate.mjs': [5, 'the package being installed'],
  'hub/lib/serve.mjs': [4, 'the board: watches for changes and lives on'],
  'hub/lib/session.mjs': [1, '/proc'],
  'hub/lib/sessions.mjs': [3, 'another program\'s transcripts, and rows the caller names'],
  'hub/lib/setup.mjs': [5, 'configs of clients'],
  'hub/lib/statemerge.mjs': [1, 'the files git hands a merge driver'],
  'hub/lib/stats.mjs': [1, 'a file the caller names'],
};
const unread = [];
for (const f of files.filter((f) => f !== 'hub/lib/base/fs.mjs')) {
  const calls = (text.get(f).match(/\b(?:readFileSync|readdirSync|readJson)\(/g) || []).length;
  if (calls !== (READS[f]?.[0] ?? 0)) unread.push(`${f}: ${calls} direct read(s), ${READS[f]?.[0] ?? 0} listed`);
}
unread.push(...Object.keys(READS).filter((f) => !text.has(f)).map((f) => `${f}: gone`));
ok(!unread.length, 'every file is read through base/fs or is on the list' + (unread.length ? ': ' + unread.join('; ') : ''));

// The facades core.mjs and queue.mjs are for what imports hubd from outside. Inside, a module names the
// file that defines what it uses: an import of a facade loads every module behind it.
const FACADES = ['hub/lib/core.mjs', 'hub/lib/queue.mjs'];
const viaFacade = files.filter((f) => [...text.get(f).matchAll(/(?:from\s+|import\(\s*|^import\s+)'(\.[^']+)'/gm)]
  .some((m) => FACADES.includes(path.posix.join(path.posix.dirname(f), m[1]))));
ok(!viaFacade.length, 'no module inside hub imports a facade' + (viaFacade.length ? ': ' + viaFacade.join(', ') : ''));

const loads = (entries, seen = new Set()) => {
  for (const f of entries) if (!seen.has(f)) { seen.add(f); loads(uses.get(f), seen); }
  return seen;
};
const families = Object.keys(FAMILIES).map((n) => `hub/lib/cli/${n}.mjs`);

// What a report does with the queues is connected by loading queue/send, not by a call: a way in that
// can write a report and does not load it would file the report and deliver nothing.
const writers = files.filter((f) => /^import\s[^'";]*\brunReport\b[^'";]*'[^']*report-report\.mjs'/m.test(text.get(f)));
const mute = ['hub/engine.mjs', ...families].filter((e) => { const c = loads([e]); return writers.some((w) => c.has(w)) && !c.has('hub/lib/queue/send.mjs'); });
ok(writers.length >= 3 && !mute.length, 'whatever can write a report loads queue/send' + (mute.length ? ': ' + mute.join(', ') : ''));

// `queue status` is what roles and timers call all day; the ceiling only comes down.
const QUEUE_STATUS_MODULES = 51;
const n = loads(['hub/cli.mjs', 'hub/lib/cli/queue.mjs']).size;
ok(n <= QUEUE_STATUS_MODULES, `queue status loads ${n} modules of hubd, the ceiling is ${QUEUE_STATUS_MODULES}`);

// every command of the table is registered by its family file, and nothing is registered outside it
const registered = (f) => [...text.get(f).matchAll(/^command\((\[[^\]]*\]|'[^']*')/gm)].flatMap((m) => [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]));
const off = Object.entries(FAMILIES).filter(([family, names]) => [...new Set(registered(`hub/lib/cli/${family}.mjs`))].sort().join() !== [...names].sort().join()).map(([family]) => family);
ok(!off.length, 'the command table and the family files agree' + (off.length ? ': ' + off.join(', ') : ''));

done();
