// heavy.mjs — the calls that read the whole hub (hub_brief, hub_whatsnew, hub_audit), run in a
// child process that ends with the call. A process keeps its peak memory long after a call is done:
// a server that answered one brief held 200 MB for the rest of its life, where its everyday calls
// need 60. A worker thread did not help (measured: the server's RSS stayed at the peak after the
// worker ended); a child's memory goes back to the system whole when it exits.
// HUBD_INPROC=1 runs them in the server's own process, as before.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

const run = async ({ tool, args, hub, transport }) => {
  // queue/send first: loading it is what connects a report to the queues (acks, replies, delivery)
  await import('./queue/send.mjs');
  const [{ setHubBase }, { setAuthorTransport }] = await Promise.all([import('./base/env.mjs'), import('./base/guard.mjs')]);
  setHubBase(hub);
  setAuthorTransport(transport);
  if (tool === 'brief') return (await import('./queue/views.mjs')).briefWithQueues(args);
  const { queueSummaryForBrief } = await import('./queue/inspect.mjs');
  const withQueues = () => ({ ...args, queues: queueSummaryForBrief({ root: args.root }) });
  if (tool === 'audit') return (await import('./core/audit-audit.mjs')).runAudit(withQueues());
  if (tool === 'whatsnew') return (await import('./core/views-session.mjs')).runWhatsNew(withQueues());
  throw new Error(`heavy: unknown call ${tool}`);
};

if (process.send && process.env.HUBD_HEAVY_CHILD === '1') {
  process.once('message', (m) => run(m).then(
    (result) => process.send({ ok: true, result }, () => process.exit(0)),
    (e) => process.send({ ok: false, message: String(e && e.message || e), code: e && e.code }, () => process.exit(0)),
  ));
}

/** Run `tool` ('brief' | 'whatsnew' | 'audit') with `args` against `hub`, in a child that exits
 *  when it answers. An error thrown there is thrown here with its message and code. */
export function runHeavy(tool, args, { hub, transport }) {
  if (process.env.HUBD_INPROC === '1') return run({ tool, args, hub, transport });
  return new Promise((resolve, reject) => {
    const c = fork(SELF, [], { env: { ...process.env, HUBD_HEAVY_CHILD: '1' }, serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    let settled = false;
    c.once('message', (m) => {
      settled = true;
      if (m.ok) resolve(m.result);
      else { const e = new Error(m.message); if (m.code) e.code = m.code; reject(e); }
    });
    c.once('error', (e) => { if (!settled) { settled = true; reject(e); } });
    c.once('exit', (code) => { if (!settled) { settled = true; reject(new Error(`heavy: the process for ${tool} ended (${code}) without an answer`)); } });
    c.send({ tool, args, hub, transport });
  });
}
