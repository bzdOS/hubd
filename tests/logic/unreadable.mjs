// unreadable.mjs — a file that is there and cannot be read is not an empty one. Every command here
// reads before it writes: each must refuse, name the file and leave it as it was.
import fs from 'node:fs';
import path from 'node:path';
import { ok, done, mktmp, cli } from './_h.mjs';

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

done();
