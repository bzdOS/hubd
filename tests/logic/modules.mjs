// modules.mjs — the shape of the sources: no module over the size limit and no import cycle.
// A file that was already over the limit has its own ceiling, which may only come down: it leaves
// the list once it fits.
import fs from 'node:fs';
import path from 'node:path';
import { REPO, ok, done, sourceFiles } from './_h.mjs';

const LIMIT = 800;
const OVER = {
  'hub/cli.mjs': 2952,
  'hub/lib/doctor.mjs': 921,
};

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
  'hub/cli.mjs': [2, 'the freeze marker, where existing is the fact; --out, already written aside and renamed'],
  'hub/lib/absorb.mjs': [1, 'new files only, all removed if one fails'],
  'hub/lib/cardmerge.mjs': [1, 'scratch files in a temporary directory'],
  'hub/lib/demo.mjs': [1, 'a demo hub made from nothing'],
  'hub/lib/keys.mjs': [1, 'written aside and renamed'],
  'hub/lib/queue/send.mjs': [1, 'the id counter, recounted from the files'],
  'hub/lib/queue/wait.mjs': [4, 'an empty own file, the offset and the waiter marks, all made again'],
  'hub/lib/queue/gc.mjs': [2, 'fold writing new files'],
  'hub/lib/scaffold.mjs': [3, 'a new team directory'],
  'hub/lib/selfupdate.mjs': [3, 'an archive unpacked in a temporary directory'],
  'hub/lib/setup.mjs': [1, 'written aside and renamed'],
};
const wrong = [];
for (const f of files.filter((f) => f !== 'hub/lib/base/fs.mjs')) {
  const calls = (text.get(f).match(/\b(?:writeFileSync|appendFileSync)\b/g) || []).length;
  if (calls !== (DIRECT[f]?.[0] ?? 0)) wrong.push(`${f}: ${calls} direct write(s), ${DIRECT[f]?.[0] ?? 0} listed`);
}
wrong.push(...Object.keys(DIRECT).filter((f) => !text.has(f)).map((f) => `${f}: gone`));
ok(!wrong.length, 'every file is written through base/fs or is on the list' + (wrong.length ? ': ' + wrong.join('; ') : ''));

done();
