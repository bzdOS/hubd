// tmp.mjs — temporary files: the suites make them through tests/_tmp only, the hub's code through
// base/temp, and what either made is gone after a normal end, a throw and a signal.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { REPO, ok, mktmp, done, sourceFiles } from './_h.mjs';

const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8').split('\n');
const past = (files, pattern) => files.flatMap((f) => read(f).flatMap((line, i) => (pattern.test(line) ? [`${f}:${i + 1}`] : [])));

const tests = fs.readdirSync(path.join(REPO, 'tests'), { recursive: true })
  .filter((f) => /\.(mjs|sh)$/.test(f) && !['_tmp.mjs', '_tmp.sh', 'run.mjs', path.join('logic', 'tmp.mjs')].includes(f))
  .map((f) => path.join('tests', f));
const bypass = past(tests, /mkdtemp|path\.(join|resolve)\(\s*os\.tmpdir\(\)|\bmktemp\b/);
ok(!bypass.length, 'no suite makes a temporary file past tests/_tmp' + (bypass.length ? ': ' + bypass.join(', ') : ''));

const code = sourceFiles('hub').filter((f) => f !== 'hub/lib/base/temp.mjs');
const own = past(code, /mkdtemp/);
ok(!own.length, 'the hub makes temporary directories through base/temp' + (own.length ? ': ' + own.join(', ') : ''));

const lib = pathToFileURL(path.join(REPO, 'hub/lib/base/temp.mjs')).href;
const ended = async (body, signal) => {
  const tmp = mktmp();
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { tempDir } from '${lib}'; tempDir('x-'); ${body}`],
    { env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp }, stdio: ['ignore', 'pipe', 'ignore'] });
  if (signal) child.stdout.once('data', () => child.kill(signal));
  await new Promise((resolve) => child.on('close', resolve));
  return fs.readdirSync(tmp);
};
ok(!(await ended('')).length, 'base/temp: gone when the process ends');
ok(!(await ended('throw new Error("x");')).length, 'base/temp: gone when the process throws');
ok(!(await ended('console.log("up"); setTimeout(() => {}, 60000);', 'SIGTERM')).length, 'base/temp: gone when SIGTERM stops the process');

done();
