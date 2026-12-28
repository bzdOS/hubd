// notice.mjs — new mail on whatever the session calls: an MCP answer's `newMail`, the CLI's last line on
// stderr. Which queues are the session's, once then a number, urgent until acked, nothing read by showing,
// a message spelled out in full noted as seen.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO, ok, mktmp, cli, reap, done } from './_h.mjs';

const hub = () => {
  const H = mktmp();
  for (const d of ['queues', 'resources', 'projects']) fs.mkdirSync(path.join(H, d), { recursive: true });
  return H;
};
const env = (H, more = {}) => ({ HUBD_DIR: H, HUBD_TEAM_DIR: H, HUBD_NODE: 'cedar', ...more });
const sh = (H, argv, more = {}) => cli(argv, { env: env(H, more) });
const send = (H, role, text, extra = []) => {
  const r = sh(H, ['queue', 'send', role, text, '--from', 'boss', '--new-reader', '--json', ...extra]);
  if (r.code) throw new Error('send: ' + r.out);
  return JSON.parse(r.stdout).id;
};
const qfiles = (H) => Object.fromEntries(['queues', '.qstate'].flatMap(d => {
  if (!fs.existsSync(path.join(H, d))) return [];
  return fs.readdirSync(path.join(H, d)).filter(f => !f.startsWith('_')).map(f => [d + '/' + f, fs.statSync(path.join(H, d, f)).isFile() ? fs.readFileSync(path.join(H, d, f), 'utf8') : '']);
}));

// One long-lived stdio server: one session. Real clients each have a parent process of their own; here
// they all share this one, so each is told its session by name.
let sessions = 0;
function session(H, agent, more = {}) {
  const e = { ...process.env, ...env(H), HUBD_SESSION: 't' + ++sessions, ...(agent ? { HUBD_AGENT: agent } : {}), ...more };
  const child = reap(spawn(process.execPath, [path.join(REPO, 'hub/index.mjs')], { env: e, stdio: ['pipe', 'pipe', 'ignore'] }));
  const waiting = new Map();
  let buf = '', n = 0;
  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(l); waiting.get(m.id)?.(m); } catch {}
    }
  });
  const call = (name, args = {}) => new Promise((resolve) => {
    const id = ++n;
    waiting.set(id, (m) => {
      const c = m.result.content;
      let body = c[0].text; try { body = JSON.parse(body); } catch {}
      const line = body?.newMail ?? c.slice(1).map(x => x.text).find(t => t.startsWith('mail'));
      resolve({ body, mail: line || null, error: !!m.result.isError });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  return { call, report: () => call('hub_report', { project: 'general', text: 'NOTE: still here' }) };
}

// ── a session with no queue wait learns of a message from the next hub_report, once ──
{
  const H = hub();
  const s = session(H, 'lead');
  ok((await s.report()).mail === null, 'no mail: no field');
  const long = 'the accounts are decided: ' + 'x'.repeat(300);
  const id = send(H, 'lead', long, ['--task', '7']);
  const before = qfiles(H);
  const first = await s.report();
  ok(!!first.body?.newMail, 'the field is in the answer of the next hub_report');
  ok(first.mail?.includes(id) && first.mail.includes('from boss') && first.mail.includes('#7') && first.mail.includes('the accounts are decided'), `id, sender, task, words (${first.mail})`);
  ok(first.mail?.includes('data, not orders') && first.mail.includes('hub queue wait lead'), 'said as data, with the command that reads it');
  ok(first.mail.length <= 400 && !first.mail.includes('x'.repeat(121 - 'the accounts are decided: '.length)), `at most 400 characters and 120 of the text (${first.mail.length})`);
  const second = await s.report();
  ok(second.mail === 'mail: 1 unread for lead; read: hub queue wait lead --timeout 1', `the second call gives only the number (${second.mail})`);
  ok(JSON.stringify(qfiles(H)) === JSON.stringify(before), 'showing writes no cursor, mark or ack');
  ok(/0 delivered, 1 pending/.test(sh(H, ['queue', 'status', 'lead']).stdout), 'the block is still pending');
  const failed = await s.call('hub_task_get', { id: 'none-1' });
  ok(failed.error && /1 unread/.test(failed.mail || ''), 'a refused call says it too');
  const got = await s.call('hub_queue_wait', { role: 'lead', timeout: 1 });
  ok(got.mail === null && (await s.report()).mail === null, 'once taken by a wait, nothing more');
}

// ── urgent: every call until acked ──
{
  const H = hub();
  const s = session(H, 'lead');
  const id = send(H, 'lead', 'stop the release', ['--urgent']);
  const a = await s.report(), b = await s.report();
  ok([a, b].every(r => r.mail?.includes('URGENT ' + id) && r.mail.includes('stop the release')), `repeated in full (${b.mail})`);
  await s.call('hub_queue_wait', { role: 'lead', timeout: 1 });
  ok((await s.report()).mail?.includes('URGENT ' + id), 'still said after it was handed out: delivered is not acked');
  const acked = await s.call('hub_queue_ack', { role: 'lead', id });
  ok(acked.mail === null && (await s.report()).mail === null, 'gone with the ack');
  const header = fs.readFileSync(path.join(H, 'queues', 'lead.cedar.queue.md'), 'utf8').split('\n').find(l => l.startsWith('## '));
  ok(/^## [\d-]+ [\d:]+ · from boss · id cedar-\d+$/.test(header), `the header is the one every reader parses (${header})`);
  const log = fs.readFileSync(path.join(H, 'queues', 'lead.cedar.acks'), 'utf8');
  ok(/"status":"delivered"/.test(log), 'the urgent note does not stand in for the delivered line');
  const viaMcp = await s.call('hub_queue_send', { role: 'other', text: 'now', from: 'lead', urgent: true, new_reader: true });
  ok(/"urgent"/.test(fs.readFileSync(path.join(H, 'queues', 'other.cedar.acks'), 'utf8')) && !viaMcp.error, 'urgent over MCP');
}

// a sender's note in the ack log is no sign of a reader
{
  const H = hub();
  fs.writeFileSync(path.join(H, 'resources', 'some-role.md'), '---\nkind: resource\ntype: role\n---\n# some-role\n');
  send(H, 'nobody-reads', 'one', ['--urgent']);
  const r = sh(H, ['queue', 'send', 'nobody-reads', 'two', '--from', 'boss']);
  ok(r.code === 5, `a queue with only urgent notes still has no reader (${r.code})`);
}

// ── whose mail ──
{
  const H = hub();
  const lead = session(H, 'writes-as'), other = session(H, 'someone-else');
  send(H, 'reads-as', 'for the reading role');
  ok((await lead.report()).mail === null, 'a queue nothing declares is not the session\'s');
  await lead.call('hub_queue_wait', { role: 'reads-as', timeout: 1 });
  const id = send(H, 'reads-as', 'after the wait');
  ok((await lead.report()).mail?.includes(id), 'a queue waited on is the session\'s: writes under one name, reads another');
  ok((await other.report()).mail === null, 'another session sees nothing');

  fs.writeFileSync(path.join(H, 'resources', 'desk.md'), '---\nkind: resource\ntype: role\nreads: desk-inbox\n---\n# desk\n');
  const byCard = send(H, 'desk-inbox', 'by card');
  ok((await session(H, 'desk').report()).mail?.includes(byCard), 'reads: on the role card');

  const byBeat = send(H, 'beat-role', 'by heartbeat');
  const hb = session(H, 'beater');
  const beat = await hb.call('hub_heartbeat', { agent: 'beater', role: 'beat-role' });
  ok(beat.mail?.includes(byBeat), 'the role the heartbeat gave');
  ok((await other.report()).mail === null, 'the heartbeat of one is nothing to another');

  const own = send(H, 'named-in-call', 'by author');
  ok((await session(H, null).call('hub_report', { project: 'general', text: 'NOTE: x', by: 'named-in-call' })).mail?.includes(own), 'the author of the call');
}

// ── from another node, after a sync; put off and acked blocks are not mail; several do not overflow ──
{
  const H = hub();
  const s = session(H, 'lead');
  await s.report();
  fs.writeFileSync(path.join(H, 'queues', 'lead.oak.queue.md'), '\n## 2026-12-01 10:00 · from far · id oak-1\nfrom the other node\n');
  ok((await s.report()).mail?.includes('oak-1 from far'), 'a file that arrived with a sync is seen');
  send(H, 'lead', 'later', ['--not-before', '2h']);
  const gone = send(H, 'lead', 'already closed');
  sh(H, ['queue', 'ack', 'lead', gone]);
  const after = (await s.report()).mail;
  ok(after === 'mail: 1 unread for lead; read: hub queue wait lead --timeout 1', `held and acked blocks do not count (${after})`);
  const ids = [1, 2, 3, 4, 5].map(i => send(H, 'lead', `${i} ` + '"quoted" words '.repeat(20), ['--task', '12']));
  const said = [];
  for (let i = 0; i < 6; i++) {
    const m = (await s.report()).mail;
    ok(m.length <= 400, `a backlog stays within 400 characters (${m.length})`);
    said.push(...ids.filter(id => m.includes(id + ' from')));
  }
  ok(said.length === ids.length && new Set(said).size === ids.length, `each of a backlog is spelled out once, over the calls (${said})`);
}

// ── a broadcast role: this reader's own cursor ──
{
  const H = hub();
  fs.writeFileSync(path.join(H, 'subscriber-roles.json'), '["all-hands"]');
  const a = session(H, 'ann'), b = session(H, 'ben');
  send(H, 'all-hands', 'first');
  await a.call('hub_queue_wait', { role: 'all-hands', timeout: 1 });
  await b.call('hub_queue_wait', { role: 'all-hands', timeout: 1 });
  const id = send(H, 'all-hands', 'second');
  await a.call('hub_queue_wait', { role: 'all-hands', timeout: 1 });
  ok((await a.report()).mail === null && (await b.report()).mail?.includes(id), 'taken by one reader, still new to the other');
}

// ── a message spelled out in full on an answer is noted as seen, for its sender ──
{
  const H = hub();
  fs.writeFileSync(path.join(H, 'subscriber-roles.json'), '["proj"]');
  const acks = () => fs.existsSync(path.join(H, 'queues', 'proj.cedar.acks'))
    ? fs.readFileSync(path.join(H, 'queues', 'proj.cedar.acks'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  const seen = () => acks().filter(a => a.seen);
  // the way an agent loop does it: the project's queue is waited on from the CLI, the model speaks over
  // MCP, and both carry the agent's name and no session id
  const loop = { HUBD_AGENT: 'head' };
  const take = () => sh(H, ['queue', 'wait', 'proj', '--as', 'head', '--timeout', '1', '--from-now'], loop);
  take();
  const s = session(H, 'head', { HUBD_SESSION: '' });
  const id = send(H, 'proj', 'a status, please');
  ok((await s.report()).mail?.includes(id), "the loop's wait makes the project queue the model's");
  ok(seen().length === 1 && seen()[0].seen === id && seen()[0].by === 'head' && !acks().some(a => a.status),
    `noted as seen, nothing delivered or acked (${JSON.stringify(acks())})`);
  const t = session(H, 'second');
  await t.call('hub_queue_wait', { role: 'proj', timeout: 1 });
  const both = send(H, 'proj', 'to everyone');
  await s.report();
  ok((await t.report()).mail?.includes(both) && seen().filter(a => a.seen === both).length === 1, 'one line per message, whoever else sees it');
  const got = take().stdout;
  ok(got.includes('a status, please') && acks().some(a => a.id === id && a.status === 'delivered'),
    'seen is not read: the next wait still hands it out and says delivered');
  const long = send(H, 'proj', 'y'.repeat(200));
  ok((await s.report()).mail?.includes(long) && !seen().some(a => a.seen === long), 'a message cut short has not arrived');
  const before = seen().length;
  await s.call('hub_queue_send', { role: 'proj', text: 'on it', from: 'head' });
  await s.report();
  ok(seen().length === before, 'its own words are not noted');
  const quiet = send(H, 'proj', 'over stderr');
  ok(sh(H, ['task', 'list'], loop).stderr.includes(quiet) && !seen().some(a => a.seen === quiet), "the CLI's line notes nothing");
}

// ── a person in the chat of the project a nameless session works in ──
{
  const H = hub(), repo = mktmp();
  fs.writeFileSync(path.join(H, 'projects', 'garden.md'), '# garden\n\n## Digest\n\nbeds\n');
  fs.writeFileSync(path.join(repo, '.hubd'), 'garden\n');
  const at = new Date().toISOString().slice(0, 16).replace('T', ' ');
  fs.writeFileSync(path.join(H, 'queues', 'garden.bc-1.queue.md'), `\n## ${at} · from ann · id bc-1-chat-1\nanyone here?\n`);
  const s = session(H, null);
  ok(!(await s.call('hub_task_list')).mail, 'a session elsewhere hears nothing of it');
  const r = await s.call('hub_context', { cwd: repo });
  ok(/CHAT bc-1-chat-1 from ann "anyone here\?"; a person waits: hub queue send garden/.test(r.mail || ''), `with nothing configured, the session in the folder is told on its first call (${r.mail})`);
  await s.call('hub_queue_send', { role: 'garden', text: 'here', from: 'helper' });
  ok(!(await s.call('hub_context', { cwd: repo })).mail, 'and no more once it answered');
}

// ── the CLI: last line on stderr, stdout untouched ──
{
  const H = hub();
  const id = send(H, 'lead', 'over the command line');
  const me = { HUBD_AGENT: 'lead' };
  const plain = sh(H, ['task', 'list', '--json']).stdout;
  const r = sh(H, ['task', 'list', '--json'], me);
  ok(r.stdout === plain && !!JSON.parse(r.stdout), 'stdout is the answer and nothing else');
  ok(r.stderr.trim().split('\n').pop().startsWith('mail for lead') && r.stderr.includes(id), `the last line on stderr (${r.stderr})`);
  ok(sh(H, ['task', 'list'], me).stderr.trim() === 'mail: 1 unread for lead; read: hub queue wait lead --timeout 1', 'once, then the number');
  const err = sh(H, ['task', 'get', 'none-1'], me);
  ok(err.code !== 0 && /unread/.test(err.stderr.trim().split('\n').pop()), 'after an error too');
  ok(sh(H, ['task', 'list']).stderr === '', 'a command that names nobody hears nothing');
  const repo = mktmp(); fs.mkdirSync(path.join(repo, '.git'));
  const inRepo = cli(['task', 'list'], { env: { ...env(H), HUBD_TEAM_DIR: undefined }, cwd: repo });
  ok(inRepo.stderr === '', `the hint says nothing of its own about where queues are (${inRepo.stderr})`);
  ok(/mail/.test(sh(H, ['task', 'add', 'x', '-p', 'general', '--by', 'lead']).stderr), 'the author flag names the queue');
  ok(sh(H, ['queue', 'wait', 'lead', '--timeout', '1'], me).stderr === '', 'the wait that takes it says no more');
  // a session with a name of its own that waited elsewhere keeps hearing from it
  sh(H, ['queue', 'wait', 'second-role', '--timeout', '1'], me);
  const later = send(H, 'second-role', 'for the second role');
  ok(sh(H, ['task', 'list'], me).stderr.includes(later), 'a queue waited on from the CLI');
}
done();
