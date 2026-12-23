// append.mjs — a record added to a log lands whole or not at all, and a torn line left by an
// earlier failure costs only itself.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, ok, mktmp, done, cli, core } from './_h.mjs';

const { appendWhole } = await import(path.join(REPO, 'hub/lib/base/fs.mjs'));
const dir = mktmp();
const read = (f) => fs.readFileSync(f, 'utf8');

const f = path.join(dir, 'a.jsonl');
appendWhole(f, '{"n":1}\n');
ok(read(f) === '{"n":1}\n', 'a missing file is created with the text alone');
fs.appendFileSync(f, '{"n":2,"tor');
appendWhole(f, '{"n":3}\n');
ok(read(f) === '{"n":1}\n{"n":2,"tor\n{"n":3}\n', 'a tail without a newline is closed before the new line');
appendWhole(f, '\n## block\n');
ok(read(f).endsWith('{"n":3}\n\n## block\n'), 'a text that starts its own line gets nothing added');
fs.writeFileSync(f, 'ab');
appendWhole(f, Buffer.from('cd'), { line: false });
ok(read(f) === 'abcd', 'carried bytes are joined as they are');

// The write is refused half way: the size limit of a child process (the shell counts it in blocks).
const g = path.join(dir, 'b.jsonl');
fs.writeFileSync(g, '{"n":1}\n');
const child = path.join(dir, 'child.mjs');
fs.writeFileSync(child, `import { appendWhole } from ${JSON.stringify(path.join(REPO, 'hub/lib/base/fs.mjs'))};
process.on('SIGXFSZ', () => {});
try { appendWhole(process.argv[2], 'x'.repeat(65536) + '\\n'); process.stdout.write('written'); }
catch (e) { process.stdout.write(e.code); }
`);
const r = spawnSync('sh', ['-c', 'ulimit -f 8; exec "$0" "$1" "$2"', process.execPath, child, g], { encoding: 'utf8' });
ok(r.stdout === 'EFBIG', `the failure reaches the caller (${r.stdout || r.stderr})`);
ok(read(g) === '{"n":1}\n', `the file is cut back to what it was (${fs.statSync(g).size} bytes)`);

// A torn line in the middle of a log costs that line alone.
const hub = mktmp();
core.setHubBase(hub); core.ensureHubDirs();
const entry = (text) => ({ ts: core.now(), project: 'pa', agent: 'alice', kind: 'note', text });
core.journalAppend(entry('before'));
fs.appendFileSync(core.JOURNAL, '{"ts":"2026-01-01 00:00","project":"pa","te');
core.journalAppend(entry('after'));
const texts = [...core.journalEntries()].map(e => e.text);
ok(texts.join() === 'before,after', `the journal is read around the torn line (${texts})`);
core.runTaskAdd({ project: 'pa', text: 'one', by: 'alice' });
fs.appendFileSync(core.TASK_EVENTS, '{"ev":"add","id":"x');
core.runTaskAdd({ project: 'pa', text: 'two', by: 'alice' });
const tasks = core.runTaskList({ status: 'all' }).tasks.map(t => t.text);
ok(tasks.join() === 'one,two', `so is the task log (${tasks})`);

// The queue and its ack log, torn the same way.
const q = mktmp(), env = { HUBD_DIR: q, HUBD_TEAM_DIR: q };
cli(['queue', 'send', 'coord', 'first order', '--from', 'alice'], { env });
const qdir = path.join(q, 'queues');
const qfile = path.join(qdir, fs.readdirSync(qdir).find(n => n.endsWith('.queue.md')));
fs.appendFileSync(qfile, '\n## 2026-01-01 00:00 · from al');
cli(['queue', 'send', 'coord', 'second order', '--from', 'alice'], { env });
const acks = qfile.replace(/\.queue\.md$/, '.acks');
const id = /· id (\S+)/.exec(read(qfile))[1];
fs.appendFileSync(acks, '{"id":"x","sta');
cli(['queue', 'ack', 'coord', id], { env });
const list = cli(['queue', 'list', 'coord'], { env });
ok(list.code === 0 && list.out.includes('first order') && list.out.includes('second order'),
  `the blocks around a torn one are read (${list.out.trim()})`);
const parsed = read(acks).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).status; } catch { return 'torn'; } });
ok(parsed.join() === 'torn,delivered,acked', `an ack written after a torn line is its own line (${parsed})`);

// The queue cursor, rewritten under a size limit it does not fit (the sender's name makes its
// watermark longer than one block): the old cursor must survive, or the queue is read all over.
const c = mktmp(), cenv = { HUBD_DIR: c, HUBD_TEAM_DIR: c };
const sender = 'alice-' + 'x'.repeat(1100);
cli(['queue', 'send', 'coord', 'one', '--from', sender], { env: cenv });
cli(['queue', 'wait', 'coord', '--timeout', '1'], { env: cenv });
const state = path.join(c, '.qstate');
const offset = path.join(state, fs.readdirSync(state).find(n => n.endsWith('.offset')));
const had = read(offset);
cli(['queue', 'send', 'coord', 'two', '--from', sender], { env: cenv });
spawnSync('sh', ['-c', 'ulimit -f 1; exec "$0" "$@"', process.execPath, path.join(REPO, 'hub/cli.mjs'), 'queue', 'wait', 'coord', '--timeout', '1'],
  { env: { ...process.env, ...cenv }, encoding: 'utf8' });
ok(had.length > 1024 && read(offset) === had, `a cursor that cannot be rewritten stays as it was (${had.length} bytes, now ${read(offset).length})`);

done();
