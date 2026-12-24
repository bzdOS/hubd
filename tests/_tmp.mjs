// _tmp.mjs — the one place a test gets a temporary directory: it goes when the test process ends,
// pass or fail, and when a signal stops the run. tests/logic/tmp.mjs holds the suites to it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const made = [];
const first = [];
const clean = () => {
  for (const fn of first.splice(0)) fn();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
};
process.on('exit', clean);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  const stop = () => {
    if (process.listenerCount(signal) > 1) return;   // the code under test handles it, and the process goes on
    clean();
    process.off(signal, stop);
    process.kill(process.pid, signal);
  };
  process.on(signal, stop);
}

/** Run before the directories are removed: ending what still writes into them. */
export const beforeClean = (fn) => { first.push(fn); };
export const tmpDir = (prefix = 'hubd-t') => made[made.push(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))) - 1];
