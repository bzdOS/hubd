// modules.mjs — the shape of the sources: no module over the size limit and no import cycle.
// A file that was already over the limit has its own ceiling, which may only come down: it leaves
// the list once it fits.
import fs from 'node:fs';
import path from 'node:path';
import { REPO, ok, done, sourceFiles } from './_h.mjs';

const LIMIT = 800;
const OVER = {
  'hub/cli.mjs': 2952,
  'hub/engine.mjs': 1151,
  'hub/lib/core.mjs': 8024,
  'hub/lib/doctor.mjs': 921,
  'hub/lib/queue.mjs': 2878,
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

done();
