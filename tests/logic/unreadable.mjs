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

done();
