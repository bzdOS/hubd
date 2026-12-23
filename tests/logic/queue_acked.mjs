// queue_acked.mjs — a block acked before any reader was handed it: it neither counts as waiting nor
// is handed out, in every view, whether the ack was made here or came with the mesh from another node
import fs from 'node:fs';
import path from 'node:path';
import { ok, mktmp, cli, core, queueLib, done } from './_h.mjs';
const { queuesNearFull, unreadLoad } = await import('../../hub/lib/queue/policy.mjs');
const { queueInventory, strandedQueues } = await import('../../hub/lib/queue/inspect.mjs');

const hub = () => {
  const H = mktmp();
  core.setHubBase(H); core.ensureHubDirs();
  fs.mkdirSync(path.join(H, 'queues'), { recursive: true });
  return H;
};
const send = (H, role, body) => queueLib.queueSendChecked(role, body, { from: 'dev-t', root: H, newReader: true }).id;
const sh = (H, ...argv) => cli(['queue', ...argv], { env: { HUBD_DIR: H } }).out;
const depth = (H, role) => queueLib.peekQueueDepth(role, { root: H }).pending;

// ── acked here, never handed out ──
{
  const H = hub();
  fs.writeFileSync(path.join(H, 'owner-roles.json'), '["pat"]');
  const closed = send(H, 'worker', 'closed before delivery'), open = send(H, 'worker', 'still waiting');
  ok(/acked/.test(sh(H, 'ack', 'worker', closed)), 'ack before delivery: the command says acked');
  const acks = fs.readFileSync(path.join(H, 'queues', 'worker.cedar.acks'), 'utf8');
  ok(!/delivered/.test(acks), 'ack before delivery: no delivered line is made up');
  ok(depth(H, 'worker') === 1, `peek: the acked block does not count (${depth(H, 'worker')})`);
  core.runHeartbeat({ agent: 'agent-w', role: 'worker' });
  const brief = queueLib.queueSummaryForBrief({ root: H }).find(x => x.role === 'worker');
  ok(brief?.pending === 1, `brief, presence and audit rows: one waiting (${brief?.pending})`);
  const load = unreadLoad('worker', { root: H });
  ok(load.msgs === 1, `limits: the sender counts one unread (${load.msgs})`);
  process.env.HUBD_QUEUE_MAX_MSGS = '2';
  ok(queuesNearFull({ root: H }).length === 0, 'doctor near-full: the acked block takes no room');
  delete process.env.HUBD_QUEUE_MAX_MSGS;
  const pending = sh(H, 'list', 'worker', '--pending');
  ok(pending.includes('still waiting') && !pending.includes('closed before delivery'), `list --pending: leaves it out (${pending})`);
  ok(/, acked\]/.test(sh(H, 'list', 'worker').split('\n').find(l => l.includes(closed)) || ''), 'list: names it acked');
  const status = sh(H, 'status', 'worker');
  ok(/0 delivered, 1 pending, 1 acked before delivery/.test(status), `status: counts it neither way (${status})`);
  const doctor = cli(['doctor'], { env: { HUBD_DIR: H } }).out;
  const row = doctor.split('\n').find(l => l.includes('worker.cedar.queue.md:')) || '';
  const size = fs.statSync(path.join(H, 'queues', 'worker.cedar.queue.md')).size;
  ok(Number(row.match(/pending (\d+)B/)?.[1]) < size * 0.7, `doctor: its bytes are not pending (${row} of ${size})`);

  const got = sh(H, 'wait', 'worker', '--timeout', '1');
  ok(got.includes('still waiting') && !got.includes('closed before delivery'), `wait: does not hand it out (${got})`);
  const again = sh(H, 'wait', 'worker', '--timeout', '1');
  ok(!again.includes('closed before delivery'), 'wait: nor on the next call');
  ok(depth(H, 'worker') === 0, 'after the wait nothing is waiting');

  const only = send(H, 'quiet', 'nobody ever reads this');
  sh(H, 'ack', 'quiet', only);
  ok(!sh(H, 'wait', 'quiet', '--timeout', '1').includes('nobody ever reads this'), 'wait: a queue of acked blocks hands out nothing');
  ok(!strandedQueues({ root: H }).some(x => x.role === 'quiet') && queueInventory({ root: H }).find(x => x.role === 'quiet')?.acked === 1,
    'stranded: an acked message waits for nobody');

  const own = send(H, 'pat', 'owner item closed');
  ok(queueLib.ownerQueueItems({ root: H, roles: ['pat'] }).length === 1, 'owner buttons: the item shows before the ack');
  sh(H, 'ack', 'pat', own);
  ok(queueLib.ownerQueueItems({ root: H, roles: ['pat'] }).length === 0, 'owner buttons: gone once acked');

  // an ack does not move the "handed out" position: the block above it is still unread
  const above = send(H, 'order', 'first'), below = send(H, 'order', 'second');
  sh(H, 'ack', 'order', below);
  ok(unreadLoad('order', { root: H }).msgs === 1 && depth(H, 'order') === 1 && sh(H, 'wait', 'order', '--timeout', '1').includes(above),
    'an ack below does not mark the block above as read');
}

// ── the ack came with the mesh: made on another node, into its own copy of the ack log ──
{
  const H = hub();
  const qfile = path.join(H, 'queues', 'worker.pine.queue.md');
  fs.writeFileSync(qfile, '\n## 2026-01-01 10:00 · from dev-t · id pine-1\nclosed on the other node\n' +
    '\n## 2026-01-01 11:00 · from dev-t · id pine-2\nwaits here\n\n## 2026-01-01 12:00 · from dev-t · id 3\nold bare id\n');
  ok(depth(H, 'worker') === 3, 'exchange: three wait before the marks arrive');
  fs.writeFileSync(qfile.replace(/\.queue\.md$/, '.acks'), JSON.stringify({ id: 'pine-1', status: 'acked', ts: '2026-01-01 13:00' }) + '\n' +
    JSON.stringify({ id: 3, status: 'acked', ts: '2026-01-01 13:00' }) + '\n');
  ok(depth(H, 'worker') === 1, `exchange: peek drops both (${depth(H, 'worker')})`);
  const pending = sh(H, 'list', 'worker', '--pending');
  ok(pending.includes('waits here') && !/closed on the other|old bare id/.test(pending), `exchange: list --pending (${pending})`);
  const status = sh(H, 'status', 'worker');
  ok(/1 pending, 2 acked before delivery/.test(status), `exchange: status (${status})`);
  ok(unreadLoad('worker', { root: H }).msgs === 1, 'exchange: limits');
  const got = sh(H, 'wait', 'worker', '--timeout', '1');
  ok(got.includes('waits here') && !/closed on the other|old bare id/.test(got), `exchange: wait (${got})`);
}

done();
