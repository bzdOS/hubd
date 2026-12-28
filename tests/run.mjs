// run.mjs — every suite, side by side: the files in tests/logic and the shell suites.
//   node tests/run.mjs              # all of them (npm test)
//   node tests/run.mjs queue cards  # only the suites whose name contains one of these
// One line per suite; a failing suite prints its FAIL lines and the tail of its output.
// Exit 1 if any suite failed, or if anything is left in the temporary directory of the run.
// Half the cores at a time (HUBD_TEST_JOBS sets it), at nice 10, which every process a suite
// starts inherits. The suites run on the machine their author works on, and one suite per core,
// each with its own git and node children, stalled it while they ran. On an eight-thread laptop
// the whole run took 104 s at four suites at a time, against 86 s at eight.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TESTS = path.dirname(fileURLToPath(import.meta.url));
// The suites read the child's output, and node prints an experimental-agent
// warning when proxy variables are set, which lands last and breaks every
// assertion on the last line. The banner is this harness's noise, not the
// answer of the command under test, so it is off for everything the suites start.
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, '--no-warnings'].filter(Boolean).join(' ');
// A shell that points at a live hub (HUBD_TEAM_DIR, PROJECT_HUB_DIR, HUBD_AGENT ...) must not
// carry that into the suites: they started CLI children that wrote their tasks and queue messages into
// that hub. Everything that decides where the hub is, or who speaks, is dropped for every suite.
for (const k of Object.keys(process.env)) if (/^HUBD_(?!TEST_)/.test(k) || k === 'PROJECT_HUB_DIR') delete process.env[k];
const shell = (f) => (/bash/.test(fs.readFileSync(path.join(TESTS, f), 'utf8').split('\n')[0]) ? 'bash' : 'sh');
// the longest first: the wall time is the slowest suite, as long as it starts at once
const suites = [
  ...['test_mesh_sync.sh', 'test_mesh_state.sh', 'test_personal_sync.sh', 'smoke_mcp.sh', 'test_sync_preserve.sh', 'check_clean.sh']
    .map(f => ({ name: f.replace(/\.sh$/, ''), cmd: shell(f), args: [path.join(TESTS, f)] })),
  ...fs.readdirSync(path.join(TESTS, 'logic')).filter(f => f.endsWith('.mjs') && !f.startsWith('_')).sort()
    .map(f => ({ name: 'logic/' + f.replace(/\.mjs$/, ''), cmd: process.execPath, args: [path.join(TESTS, 'logic', f)] })),
];
const want = process.argv.slice(2);
const todo = want.length ? suites.filter(s => want.some(w => s.name.includes(w))) : suites;
if (!todo.length) { console.error(`no suite matches ${want.join(' ')}; suites: ${suites.map(s => s.name).join(' ')}`); process.exit(2); }

const width = Math.max(...todo.map(s => s.name.length));
const cores = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
const jobs = Math.max(1, parseInt(process.env.HUBD_TEST_JOBS || '', 10) || Math.max(2, Math.floor(cores / 2)));
try { os.setPriority(Math.max(os.getPriority(), 10)); } catch {}   // never raises it; a platform that refuses runs as is
const t0 = Date.now();
// every suite gets this as its temporary directory: what is in it at the end was left behind
// (npm writes Node's compile cache there on its own, so the suites run with it off)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hubd-run-'));
// each suite leads its own process group, so a stopped run takes what the suites started
const running = new Set();
const signalAll = (signal) => { for (const p of running) { try { process.kill(-p.pid, signal); } catch { p.kill(signal); } } };
let stopped = null;
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { stopped = signal; queue.length = 0; signalAll(signal); });
let failed = 0, passTotal = 0;

function runOne(s) {
  return new Promise((resolve) => {
    const start = Date.now();
    const p = spawn(s.cmd, s.args, { cwd: path.dirname(TESTS), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, TMPDIR: TMP, TEMP: TMP, TMP, NODE_DISABLE_COMPILE_CACHE: '1' } });
    const child = p;
    running.add(child);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => {
      running.delete(child);
      // a suite can print several "N pass, M fail" lines, one per part
      const parts = [...out.matchAll(/^(\d+) pass, (\d+) fail/gm)];
      const p = parts.reduce((n, m) => n + Number(m[1]), 0), f = parts.reduce((n, m) => n + Number(m[2]), 0);
      const secs = ((Date.now() - start) / 1000).toFixed(1).padStart(5);
      const summary = parts.length ? `${p} pass, ${f} fail` : '';
      passTotal += p;
      console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${s.name.padEnd(width)} ${secs}s  ${summary}`);
      if (code !== 0) {
        failed++;
        const lines = out.trimEnd().split('\n');
        const fails = lines.filter(l => l.startsWith('FAIL '));
        for (const l of fails) console.log('       ' + l);
        for (const l of lines.slice(-15)) if (!fails.includes(l)) console.log('     | ' + l);
      }
      resolve();
    });
  });
}

const queue = [...todo];
await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
  while (queue.length) await runOne(queue.shift());
}));
const left = fs.readdirSync(TMP).sort();
fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 });
if (stopped) {
  process.removeAllListeners(stopped);
  process.kill(process.pid, stopped);
  await new Promise(() => {});
}
if (left.length) console.log(`\nFAIL the suites left ${left.length} in their temporary directory:\n  ${left.join('\n  ')}`);
console.log(`\n${todo.length - failed}/${todo.length} suites passed, ${passTotal} checks, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
process.exit(failed || left.length ? 1 : 0);
