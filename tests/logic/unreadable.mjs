// unreadable.mjs — a file that is there and cannot be read is not an empty one. Every command here
// reads before it writes: each must refuse, name the file and leave it as it was.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ok, done, mktmp, cli, REPO } from './_h.mjs';

const hub = () => {
  const dir = mktmp();
  const env = { HUBD_DIR: dir, HUBD_TEAM_DIR: dir, HOME: mktmp(), HUBD_AGENT: 'probe-a', HUBD_NODE: 'n1' };
  return { dir, env, run: (...a) => cli(a, { env }), at: (...p) => path.join(dir, ...p) };
};
const read = (f) => fs.readFileSync(f, 'utf8');
const BROKEN = '{"claims": [<<<<<<< torn';
const refused = (r, name) => r.code !== 0 && r.stderr.includes('hub file unreadable') && r.stderr.includes(name);
// a directory in the file's place reads as EISDIR for any user, root included
const block = (f) => { fs.rmSync(f, { force: true }); fs.mkdirSync(f, { recursive: true }); };

// claims
{
  const h = hub();
  ok(h.run('claim', 'p1', 'area-one').code === 0, 'a claim on a hub without claims.json is taken');
  const f = h.at('claims.json');
  for (const [what, text] of [['broken JSON', BROKEN], ['another shape', '{}\n']]) {
    fs.writeFileSync(f, text);
    ok(refused(h.run('claim', 'p1', 'other'), 'claims.json'), `claim refuses claims.json with ${what}`);
    ok(refused(h.run('release', 'p1', 'area-one'), 'claims.json'), `release refuses it (${what})`);
    ok(refused(h.run('claim', 'check', 'p1', 'area-one'), 'claims.json'), `claim check does not call the area free (${what})`);
    ok(read(f) === text, `claims.json with ${what} is left as it was`);
  }
  const d = h.run('doctor');
  ok(d.out.includes('hub file unreadable') && d.out.includes('claims.json') && d.out.includes('journal:'), 'doctor reports it and finishes the report');

  h.run('task', 'add', 'a task', '-p', 'p1');
  const id = (h.run('task', 'list').out.match(/#(\S+)/) || [])[1];
  const r = h.run('task', 'done', id, '--why', 'ran the suite, 41 checks passed');
  ok(r.code === 0 && /not released/.test(r.out), 'closing a task says its claims were not released');
  ok(read(f) === '{}\n', 'and leaves claims.json alone');
}

// project aliases
{
  const h = hub();
  h.run('report', '-p', 'old', '-m', 'FACT: first');
  h.run('report', '-p', 'new', '-m', 'FACT: first');
  const f = h.at('project-aliases.json');
  fs.writeFileSync(f, '{"kept": "other",,}\n');
  ok(refused(h.run('cards', 'merge', 'old', 'new', '--apply'), 'project-aliases.json'), 'card merge refuses broken aliases');
  ok(read(f) === '{"kept": "other",,}\n', 'the aliases file is left as it was');
  ok(fs.existsSync(h.at('projects', 'old.md')), 'and no card moved');
  const events = () => fs.readdirSync(h.dir).filter((n) => n.endsWith('.jsonl')).map((n) => read(h.at(n))).join('');
  const before = events();
  ok(refused(h.run('task', 'add', 'a task', '-p', 'kept'), 'project-aliases.json'), 'a write does not take an unreadable alias map for none');
  ok(events() === before, 'nothing was filed under the old name');
}

// read marks and the cursor
{
  const h = hub();
  h.run('queue', 'send', 'r1', 'one');
  ok(h.run('queue', 'wait', 'r1', '--timeout', '1').out.includes('one'), 'the first message arrives');
  const mark = h.at('queues', 'read', 'r1.n1.json');
  fs.writeFileSync(mark, BROKEN);
  h.run('queue', 'send', 'r1', 'two');
  const r = h.run('queue', 'wait', 'r1', '--timeout', '1');
  ok(r.code === 0 && r.out.includes('two') && r.stderr.includes('read mark not written'), 'the message still arrives, and the lost mark is said');
  ok(read(mark) === BROKEN, 'the broken mark file is left as it was');
  const q = read(h.at('queues', 'r1.n1.queue.md'));
  ok(refused(h.run('queue', 'dedupe', 'r1', '--min', '2', '--apply'), 'r1.n1.json') && read(h.at('queues', 'r1.n1.queue.md')) === q,
    'dedupe drops nothing while a mark that could anchor a block cannot be read');

  h.run('queue', 'send', 'r1', 'three');
  const off = h.at('.qstate', 'r1.n1.queue.md.offset');
  block(off);
  const w = h.run('queue', 'wait', 'r1', '--timeout', '1');
  ok(w.code !== 0 && !w.stdout.includes('one'), 'an unreadable cursor does not hand the queue out from its start');
  ok(fs.statSync(off).isDirectory(), 'and is left as it was');
}
{
  const h = hub();
  h.run('queue', 'send', 'r1', 'one');
  const acks = h.at('queues', 'r1.n1.acks');
  block(acks);
  const w = h.run('queue', 'wait', 'r1', '--timeout', '1');
  ok(refused(w, 'r1.n1.acks'), 'an unreadable ack log refuses the wait');
  ok(!fs.existsSync(h.at('.qstate', 'r1.n1.queue.md.offset')), 'and the cursor does not pass the block');
  fs.rmdirSync(acks);
  ok(h.run('queue', 'wait', 'r1', '--timeout', '1').out.includes('one'), 'which arrives once the log can be read');
}

// block numbers: nothing they are counted from may be skipped
for (const [what, rel] of [
  ['the queue file', ['queues', 'r1.n1.queue.md']],
  ['its ack log', ['queues', 'r1.n1.acks']],
  ['another queue of this node', ['queues', 'r2.n1.queue.md']],
  ['an archived queue', ['queues', 'archive', 'r2.n1.queue.md']],
  ['the archive', ['queues', 'archive']],
  ['the counter', ['.qstate', 'ids.n1']],
]) {
  const h = hub();
  h.run('queue', 'send', 'r1', 'one', '--new-reader');
  const q = h.at('queues', 'r1.n1.queue.md');
  const before = read(q);
  const counter = h.at('.qstate', 'ids.n1');
  if (rel[1] !== 'ids.n1') fs.rmSync(counter);
  const target = h.at(...rel);
  if (rel[rel.length - 1] === 'archive') { fs.writeFileSync(target, 'a file where the archive belongs\n'); }
  else block(target);
  const r = h.run('queue', 'send', 'r1', 'two', '--new-reader');
  ok(refused(r, rel[rel.length - 1]), `send refuses when ${what} cannot be read`);
  if (rel[1] !== 'r1.n1.queue.md') ok(read(q) === before, `and adds no block (${what})`);
  if (rel[1] !== 'ids.n1') ok(!fs.existsSync(counter), `and writes no counter (${what})`);
  else ok(fs.statSync(counter).isDirectory(), 'and the counter is left as it was');
}

// other state a command reads and then rewrites: an unreadable copy is never written over
{
  const same = (file, text, argv, name, msg) => {
    fs.mkdirSync(path.dirname(h.at(...file)), { recursive: true });
    fs.writeFileSync(h.at(...file), text);
    const r = h.run(...argv);
    ok(refused(r, name), `${msg}: refused`);
    ok(read(h.at(...file)) === text, `${msg}: ${name} is left as it was`);
    fs.rmSync(h.at(...file));
  };
  let h = hub();
  h.run('report', '-p', 'p1', '-m', 'FACT: first');
  same(['.watch', 'w1.json'], BROKEN, ['watch', '--as', 'w1'], 'w1.json', 'watch keeps a torn cursor');
  same(['.sweep', 'n1.json'], BROKEN, ['sweep'], 'n1.json', 'sweep keeps a torn stamp');
  same(['.env-state.json'], BROKEN, ['gc'], '.env-state.json', 'gc keeps torn session records');
  {
    // hub_whatsnew has no command line form: called as the server calls it, in a process of its own
    fs.writeFileSync(h.at('.checkins.json'), BROKEN);
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      `const core = await import('${REPO}/hub/lib/core.mjs'); core.runWhatsNew({ agent: 'probe-a' });`],
      { env: { ...process.env, ...h.env }, encoding: 'utf8' });
    ok(r.status !== 0 && r.stderr.includes('hub file unreadable') && read(h.at('.checkins.json')) === BROKEN, 'whatsnew keeps torn checkpoints');
  }
  same(['presence', 'probe-a.json'], BROKEN, ['heartbeat', 'probe-a'], 'probe-a.json', 'heartbeat keeps a torn record');

  // rules.json and sense.json are rules: unreadable is not "none declared"
  h = hub();
  fs.writeFileSync(h.at('rules.json'), BROKEN);
  ok(refused(h.run('report', '-p', 'p1', '-m', 'just some words'), 'rules.json'), 'a report does not take broken rules for no rules');
  ok(!fs.readdirSync(h.dir).some((n) => n.startsWith('journal.')), 'and nothing was journalled');

  // tasks.json with no event log is the only copy of the tasks
  h = hub();
  fs.writeFileSync(h.at('tasks.json'), BROKEN);
  ok(refused(h.run('task', 'add', 'a task', '-p', 'p1'), 'tasks.json'), 'a task is not added over a torn tasks.json');
  ok(read(h.at('tasks.json')) === BROKEN, 'tasks.json is left as it was');

  // a task segment of this node that cannot be read is not one with no ids in it
  h = hub();
  h.run('task', 'add', 'a task', '-p', 'p1');
  block(h.at('tasks.n1-2020-01.events.jsonl'));
  const events = read(h.at('tasks.n1.events.jsonl'));
  ok(h.run('task', 'add', 'another', '-p', 'p1').code !== 0, 'no task id is given out past an unreadable segment');
  ok(read(h.at('tasks.n1.events.jsonl')) === events, 'and no event is appended');
}

// the hub directory itself, asked at the door
const said = (r, dir, code) => r.code !== 0 && r.stdout === '' && r.stderr.includes(`hub dir unreadable: ${dir}: ${code} (chosen via env HUBD_`);
const at = (dir) => { const env = { HUBD_DIR: dir, HUBD_TEAM_DIR: dir, HOME: mktmp(), HUBD_AGENT: 'probe-a', HUBD_NODE: 'n1' }; return (...a) => cli(a, { env }); };
const readers = [['status'], ['task', 'list'], ['queue', 'status'], ['log'], ['brief'], ['claim', 'check', 'p1', 'x']];
{
  const gone = path.join(mktmp(), 'no-such-hub');
  const run = at(gone);
  for (const a of readers) ok(said(run(...a), gone, 'ENOENT'), `${a.join(' ')} refuses a hub that is not there`);
  ok(!fs.existsSync(gone), 'and reading does not make it');
  const d = run('doctor');
  ok(d.code !== 0 && d.out.includes('hub dir unreadable') && d.out.includes('journal:'), 'doctor reports it and finishes the report');
  ok(run('version').code === 0 && run('--help').code === 0, 'help and version need no hub');
  ok(run('task', 'add', 'first', '-p', 'p1').code === 0 && run('task', 'list').out.includes('first'), 'the first write makes the hub');
}
{
  const file = path.join(mktmp(), 'hub');
  fs.writeFileSync(file, 'not a directory\n');
  const run = at(file);
  for (const a of [...readers, ['task', 'add', 'x', '-p', 'p1'], ['queue', 'send', 'r1', 'x']]) {
    const r = run(...a);
    ok(said(r, file, 'ENOTDIR') && r.stderr.trim().split('\n').length === 1, `${a.join(' ')} refuses a file in the hub's place, in one line`);
  }
  ok(read(file) === 'not a directory\n', 'the file is left as it was');
  ok(said(at(path.join(file, 'below'))('status'), path.join(file, 'below'), 'ENOTDIR'), 'a path through a file is not a missing hub');
}
{
  const empty = mktmp();
  const run = at(empty);
  for (const a of readers.slice(0, 5)) ok(run(...a).code === 0, `${a.join(' ')} answers on a new empty hub`);
  // the queues come from the team directory: one that is named and missing is not an empty one
  const team = path.join(mktmp(), 'gone');
  const r = cli(['queue', 'status'], { env: { HUBD_DIR: empty, HUBD_TEAM_DIR: team, HOME: mktmp() } });
  ok(said(r, team, 'ENOENT'), 'a missing team directory is refused too');
}
// over MCP it is a tool error, and the server answers the next call
{
  const file = path.join(mktmp(), 'hub');
  fs.writeFileSync(file, 'x\n');
  const call = (id, name, args) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const r = spawnSync(process.execPath, [path.join(REPO, 'hub/engine.mjs')], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, HUBD_DIR: file, HUBD_TEAM_DIR: file, HOME: mktmp(), HUBD_AGENT: 'probe-a' },
    input: [call(1, 'hub_status', {}), call(2, 'hub_task_add', { text: 't', project: 'p1' })].join('\n') + '\n',
  });
  const answers = r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  ok(answers.length === 2 && answers.every((a) => a.result.isError && a.result.content[0].text.includes('hub dir unreadable')), 'each tool call is refused with the reason');
}

// A command that reads fails whole: nothing on stdout that a pipe would take for the whole answer.
{
  const h = hub();
  h.run('task', 'add', 'a task', '-p', 'p1');
  h.run('queue', 'send', 'r1', 'one');
  h.run('report', '-p', 'p1', '-m', 'FACT: first', '--digest', 'd');
  const whole = (r, name) => refused(r, name) && r.stdout === '';
  const card = h.at('projects', 'p1.md');
  block(card);
  for (const a of [['status'], ['brief'], ['card', 'show', 'p1']]) {
    const r = h.run(...a);
    ok(whole(r, 'p1.md'), `${a.join(' ')} fails whole on a card it cannot read`);
  }
  const d = h.run('doctor');
  ok(/WARNING hub file unreadable: \S*p1\.md/.test(d.out) && /doctor: \d+ warning/.test(d.out), 'doctor names it and finishes its report');
  fs.rmdirSync(card);
  block(path.join(h.dir, 'queues', 'r1.n1.queue.md'));
  ok(whole(h.run('queue', 'status'), 'queue.md'), 'queue status fails whole on a queue file it cannot read');
  block(h.at('journal.n0.jsonl'));
  ok(whole(h.run('log'), 'journal.n0.jsonl'), 'log fails whole on a journal file it cannot read');
  ok(h.run('queue', '--help').code === 0, 'help needs none of it');
  const s = h.run('cards');
  ok(s.code === 1 && /cards compact/.test(s.stdout), 'a missing subcommand still lists them on stdout');
}

// rights (EACCES). Root reads anything, so the child loads the modules and then gives root up.
{
  const dir = mktmp();
  fs.chmodSync(dir, 0o755);
  const closed = path.join(dir, 'closed.json'), shut = path.join(dir, 'shut');
  fs.writeFileSync(closed, '{}\n', { mode: 0o000 });
  fs.mkdirSync(shut, { mode: 0o000 });
  const code = `const io = await import(${JSON.stringify(path.join(REPO, 'hub/lib/base/fs.mjs'))});
    if (process.getuid() === 0) process.setuid(65534);
    const why = (fn) => { try { return String(fn()); } catch (e) { return e.code || e.message; } };
    console.log(JSON.stringify([why(() => io.readText(${JSON.stringify(closed)})), why(() => io.readDir(${JSON.stringify(shut)})), why(() => io.requireHubDir())]));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, HUBD_DIR: shut, HUBD_TEAM_DIR: shut } });
  if (/EPERM|EINVAL/.test(r.stderr)) console.log('SKIP rights: this root cannot become another user');
  else {
    const [text, names, door] = JSON.parse(r.stdout || '["","",""]');
    ok(text === 'EACCES' && names === 'EACCES', 'a file and a directory closed to this user are errors, not empty ones');
    ok(door.startsWith(`hub dir unreadable: ${shut}: EACCES`), 'and a closed hub is refused at the door');
  }
  fs.chmodSync(shut, 0o755);
}

done();
