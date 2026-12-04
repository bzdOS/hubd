// redeliver.mjs — a block is leased to the session that took it. A turn that died after the cursor
// moved took the block with it, and the queue read healthy; four orders of one head were lost so in
// a day. The "delivered" line names the taking session (pid and start time) and node; once that
// session is gone and the block is not acked, the next wait hands it out again, marked, up to three
// hand-outs in all. Nothing is guessed from time.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ok, mktmp, core, queueLib, done } from './_h.mjs';
import { startToken } from '../../hub/lib/session.mjs';

const R = mktmp();
core.setHubBase(R); core.ensureHubDirs();
const q = queueLib;
const send = (text, o = {}) => { const f = q.queueSend('w', text, { from: 'head', root: R, ...o });
  return /· id (\S+)/.exec(fs.readFileSync(f, 'utf8').trim().split('\n').filter(l => l.startsWith('## ')).pop())[1]; };
const wait = (holder = null) => q.queueWait('w', { timeout: 0, root: R, holder });
// a session: a live process, named as session.mjs names an MCP client
const sessions = [];
const session = () => { const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); sessions.push(c);
  return { c, holder: `p-${c.pid}-${startToken(c.pid)}` }; };
const end = (s) => new Promise(res => { s.c.once('exit', res); s.c.kill('SIGKILL'); });

const A = session(), B = session();
await new Promise(r => setTimeout(r, 200));
const id1 = send('first order: rebuild the index');
let r = await wait(A.holder);
ok(r.changed && /first order/.test(r.text) && !r.redelivered, 'session A takes the block');
const line = fs.readFileSync(fs.readdirSync(path.join(R, 'queues')).filter(f => f.endsWith('.acks')).map(f => path.join(R, 'queues', f))[0], 'utf8');
ok(line.includes(`"holder":"${A.holder}"`) && line.includes('"node"'), 'its delivered line names the session and the node');
ok(!(await wait(B.holder)).changed, 'while A lives the block is A\'s, however long its turn');

await end(A);
r = await wait(B.holder);
ok(r.changed && /first order/.test(r.text) && /again, 2 of 3: the session that took it at .* ended without acking it/.test(r.text) && /hub queue ack w /.test(r.text) && (r.redelivered || []).map(String).includes(String(id1)),
  `A ended without an ack: the next wait hands it out again, marked (${(r.text || '').split('\n')[1]})`);
ok(!(await wait(B.holder)).changed, 'now leased to B, which lives: not again');
q.queueAck('w', id1, { root: R });
await end(B);
ok(!(await wait()).changed, 'acked, its holder gone: it stays handled');

// at most three hand-outs in all
const C1 = session(), C2 = session(), C3 = session(), C4 = session();
await new Promise(r => setTimeout(r, 200));
send('second order: check the disk');
await wait(C1.holder); await end(C1);
r = await wait(C2.holder); ok(/again, 2 of 3/.test(r.text), 'second hand-out'); await end(C2);
r = await wait(C3.holder); ok(/again, 3 of 3/.test(r.text), 'third'); await end(C3);
ok(!(await wait(C4.holder)).changed, 'and no fourth');
await end(C4);

// a pid that lives on in another process is not the holder
const D = session(); await new Promise(r => setTimeout(r, 200));
const idD = send('third order: rotate the logs');
await wait(`p-${D.c.pid}-someotherstart`);
ok((await wait(D.holder)).changed, 'a holder whose pid now belongs to another process is gone');
q.queueAck('w', idD, { root: R });

// what is not checked stays as it was
send('taken by the CLI'); await wait(null);
ok(!(await wait(D.holder)).changed, 'a block taken with no holder (the CLI) is not handed out again');
send('taken on another node');
await wait(`p-1-x`);   // a holder whose pid we cannot read as gone (pid 1 lives)
const af = fs.readdirSync(path.join(R, 'queues')).filter(f => f.endsWith('.acks')).map(f => path.join(R, 'queues', f))[0];
fs.writeFileSync(af, fs.readFileSync(af, 'utf8').replace(/"holder":"p-1-x","node":"[^"]+"/, '"holder":"p-999999-x","node":"elsewhere"'));
ok(!(await wait(D.holder)).changed, "a block whose holder is on another node is that node's to hand out");

// a block about a closed task is not handed out again
const t = core.runTaskAdd({ project: 'app', text: 'measure the node memory', by: 'head' }).task;
const E = session(); await new Promise(r => setTimeout(r, 200));
send('measure it', { task: t.id }); await wait(E.holder);
core.runTaskUpdate({ id: t.id, status: 'done', why: 'free -m: 812 of 2048 MB used, measured by the script', by: 'head' });
await end(E);
ok(!(await wait(D.holder)).changed, 'its task closed: not again');

await end(D);
for (const s of sessions) try { s.c.kill('SIGKILL'); } catch {}
done();
