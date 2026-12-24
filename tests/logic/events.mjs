// events.mjs — the board's live feed: GET /api/events is a Server-Sent Events stream that says,
// as it happens, what moved in the hub (tasks, the journal, who is here), so a page shows a task
// changing column without polling. These tests run the real server and read the stream the way a
// browser does. The server only reads: nothing here asks it to write.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO, ok, mktmp, cli, freePort, reap, T0, core, done } from './_h.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// the board as a child process, up when it has said its banner
async function board(env) {
  const port = await freePort();
  const srv = reap(spawn(process.execPath, [path.join(REPO, 'hub/cli.mjs'), 'serve', '-p', String(port)],
    { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'ignore'] }));
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('board did not start')), 8000);
    srv.stdout.on('data', (d) => { if (String(d).includes('hubd kanban')) { clearTimeout(to); resolve(); } });
  });
  return { port, srv };
}

// One reader of the stream, as EventSource is: it keeps every `change` event and counts the comment
// lines (the heartbeat). wait(pred, ms, from) resolves with the first event at index `from` or later
// that pred accepts, or null on timeout.
function sse(port, q = '') {
  const c = { status: 0, headers: {}, body: '', events: [], comments: 0, ended: false };
  c.req = http.get({ host: '127.0.0.1', port, path: '/api/events' + q, headers: { accept: 'text/event-stream' } }, (res) => {
    c.status = res.statusCode; c.headers = res.headers; res.setEncoding('utf8');
    let buf = '';
    res.on('data', (d) => {
      if (res.statusCode !== 200) { c.body += d; return; }
      buf += d;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n');
        if (data) { try { c.events.push(JSON.parse(data)); } catch { c.events.push({ bad: data }); } }
        else if (block.split('\n').some(l => l.startsWith(':'))) c.comments++;
      }
    });
    res.on('end', () => { c.ended = true; });
    res.on('error', () => { c.ended = true; });
  });
  c.req.on('error', () => { c.ended = true; });
  c.opened = new Promise(r => { const t = setInterval(() => { if (c.status) { clearInterval(t); r(); } }, 10); });
  c.wait = async (pred, ms = 4000, from = 0) => {
    const end = Date.now() + ms;
    for (;;) {
      for (let i = from; i < c.events.length; i++) if (pred(c.events[i])) return c.events[i];
      if (Date.now() > end || c.ended) return null;
      await sleep(15);
    }
  };
  // One write can reach the stream as two events: a look taken while the writer was still at work,
  // then one after it. A check that nothing is sent starts once the stream has been still.
  c.still = async (ms = 1000) => {
    for (let seen = -1; seen !== c.events.length;) { seen = c.events.length; await sleep(ms); }
    return c.events.length;
  };
  c.close = () => c.req.destroy();
  return c;
}

const ids = (list) => list.map(t => t.id);
const get = async (port, p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { code: r.status, text: await r.text(), type: r.headers.get('content-type') || '' }; };

// ── one hub: what the stream says as the hub changes ──
{
  const X = mktmp();
  const env = { HUBD_DIR: X, HUBD_TEAM_DIR: X };
  const hub = (...argv) => cli(argv, { env });
  hub('init', X);
  hub('task', 'add', '-p', 'web', 'Seeded before anyone watched', '--by', 'seed');
  const { port } = await board(env);

  const a = sse(port);
  await a.opened;
  ok(a.status === 200 && /text\/event-stream/.test(a.headers['content-type'] || ''), `events: the stream opens as text/event-stream (got ${a.status} ${a.headers['content-type']})`);
  ok(/no-cache/.test(a.headers['cache-control'] || ''), 'events: and is not cached');
  const first = await a.wait(() => true);
  ok(first && first.initial === true && Array.isArray(first.kanban && first.kanban.queued) && first.kanban.queued.length === 1
    && ['tasks', 'journal', 'presence'].every(s => first.scopes.includes(s)),
  'events: the first event is the board as it is now, flagged initial, with every scope');
  ok(first && typeof first.hash === 'string' && first.hash.length > 8 && Array.isArray(first.presence), 'events: it carries a hash and who is here');

  // a new task
  let n = a.events.length;
  const added = hub('task', 'add', '-p', 'web', 'Make the board move', '--by', 'lead').out;
  const id = (added.match(/#(\S+?)[: ]/) || [])[1];
  const e1 = await a.wait(e => e.kanban && e.kanban.queued.some(t => t.id === id), 4000, n);
  ok(id && e1 && e1.initial === false && e1.scopes.includes('tasks'), `events: a task added shows up in the next event, in Open (id ${id})`);
  ok(e1 && e1.journal.some(j => String(j.text).includes(id)), 'events: with the journal entry it wrote, as a delta');
  ok(e1 && e1.seq > 0, 'events: events are numbered');

  // moving it to a column: one event, and it is gone from the one it left
  n = a.events.length;
  hub('task', 'update', id, '--assignee', 'dev-atlas', '--by', 'lead');
  const e2 = await a.wait(e => e.kanban && e.kanban.inProgress.some(t => t.id === id), 4000, n);
  ok(e2 && !ids(e2.kanban.queued).includes(id) && e2.scopes.includes('tasks'), 'events: handing a task to someone moves it to In progress and out of Open in the same event');

  // closing it
  n = a.events.length;
  hub('task', 'done', id, '--why', 'test: the board showed the move live', '--by', 'dev-atlas');
  const e3 = await a.wait(e => e.kanban && e.kanban.doneToday.some(t => t.id === id), 4000, n);
  ok(e3 && !ids(e3.kanban.inProgress).includes(id), 'events: closing it moves it to Done today');

  // a line in the journal alone
  n = a.events.length;
  hub('report', 'The stream carries a plain report', '-p', 'web', '--agent', 'dev-atlas');
  const e4 = await a.wait(e => e.journal.some(j => /plain report/.test(j.text)), 4000, n);
  ok(e4 && e4.scopes.includes('journal') && !e4.scopes.includes('tasks'), 'events: a report moves the journal scope only');
  const row = e4 && e4.journal.find(j => /plain report/.test(j.text));
  ok(row && row.agent === 'dev-atlas' && row.project === 'web' && typeof row.ts === 'string', 'events: a journal delta carries ts, project, agent and text');

  // a fact is kept in the project, not in the journal: the board's views may show it, so it is `other`
  n = a.events.length;
  hub('report', 'FACT: the stream tells a fact apart from a note', '-p', 'web', '--agent', 'dev-atlas');
  const e5 = await a.wait(e => e.scopes.includes('other'), 4000, n);
  ok(e5 && !e5.scopes.includes('tasks') && !e5.scopes.includes('journal') && e5.kanban === undefined, 'events: a fact moves `other` alone and carries no board');

  // a second reader gets the same board, and one leaving does not disturb the other
  const b = sse(port);
  await b.opened;
  const bFirst = await b.wait(() => true);
  ok(bFirst && bFirst.initial === true && bFirst.kanban.doneToday.some(t => t.id === id), 'events: a reader who joins late starts from the board as it is now');
  b.close();
  n = a.events.length;
  hub('task', 'add', '-p', 'web', 'After a reader left', '--by', 'lead');
  ok(await a.wait(e => e.kanban && e.kanban.queued.some(t => t.text === 'After a reader left'), 4000, n), 'events: one reader leaving leaves the others fed');

  // nothing moved: nothing is sent (the kanban stamps a new minute on its own, and that is not news)
  n = await a.still();
  await sleep(1500);
  ok(a.events.length === n, `events: while nothing changes, nothing is sent (got ${JSON.stringify(a.events.slice(n).map(e => e.scopes))})`);

  // presence: a first beat is news, the same beat again is not, a change of state is
  n = a.events.length;
  hub('heartbeat', 'dev-atlas', '--role', 'dev', '--status', 'wiring the flag', '--state', 'turn');
  const p1 = await a.wait(e => e.scopes.includes('presence'), 4000, n);
  const me = p1 && (p1.presence || []).find(r => r.agent === 'dev-atlas');
  ok(me && me.state === 'turn' && me.alive === true && me.status === 'wiring the flag', 'events: a first heartbeat arrives as presence, with its state and status');
  n = await a.still();
  hub('heartbeat', 'dev-atlas', '--role', 'dev', '--status', 'wiring the flag', '--state', 'turn');
  await sleep(1200);
  ok(a.events.length === n, `events: the same heartbeat again is not news (got ${JSON.stringify(a.events.slice(n).map(e => e.scopes))})`);
  hub('heartbeat', 'dev-atlas', '--role', 'dev', '--status', 'waiting on review', '--state', 'waiting');
  const p2 = await a.wait(e => e.scopes.includes('presence'), 4000, n);
  const me2 = p2 && (p2.presence || []).find(r => r.agent === 'dev-atlas');
  ok(me2 && me2.state === 'waiting', 'events: a change of state is');

  // the plain endpoints the page falls back to
  const pr = JSON.parse((await get(port, '/api/presence')).text);
  ok(Array.isArray(pr.agents) && pr.agents.some(r => r.agent === 'dev-atlas' && r.state === 'waiting'), '/api/presence: who is here, the same rows the stream carries');
  const kb = JSON.parse((await get(port, '/api/kanban')).text);
  ok(kb.queued.length === 2 && kb.doneToday.some(t => t.id === id), '/api/kanban: still answers beside the stream');

  // the server only reads
  const post = await fetch(`http://127.0.0.1:${port}/api/events`, { method: 'POST' });
  ok(post.status === 405, `events: a POST is refused (got ${post.status})`);

  // a client that drops: the server keeps serving, and a reconnect gets the board
  a.close();
  await sleep(200);
  ok((await get(port, '/api/kanban')).code === 200, 'events: a reader that drops does not hurt the server');
  const c = sse(port);
  await c.opened;
  const cFirst = await c.wait(() => true);
  ok(cFirst && cFirst.initial === true && cFirst.kanban.queued.length === 2, 'events: a reconnect gets the board as it is, whatever it missed');
  c.close();

  // the page itself
  const page = await get(port, '/');
  ok(page.code === 200 && /text\/html/.test(page.type) && /new EventSource\('\/api\/events'/.test(page.text), 'page: it subscribes to /api/events');
  ok(!/<(?:script|link)\b[^>]*\b(?:src|href)=["']?https?:/i.test(page.text) && !/url\(\s*["']?https?:/i.test(page.text) && !/@import/i.test(page.text),
    'page: no script, stylesheet or font comes from outside');
  ok(/prefers-color-scheme:\s*dark/.test(page.text) && /prefers-reduced-motion/.test(page.text), 'page: a dark scheme, and no motion for those who ask for none');
}

// ── the stream's own timers: a heartbeat comment on a quiet stream, and nothing left behind ──
{
  const X = mktmp();
  core.setHubBase(X); core.ensureHubDirs();
  core.runTaskAdd({ project: 'web', text: 'In-process', by: 'seed' });
  const { startServer } = await import(path.join(REPO, 'hub/lib/serve.mjs'));
  const port = await freePort();
  const server = startServer(port, { heartbeatMs: 120, tickMs: 120, debounceMs: 20, quiet: true });
  await new Promise(r => (server.listening ? r() : server.once('listening', r)));
  const s = sse(port);
  await s.opened;
  await s.wait(() => true);
  await sleep(700);
  ok(s.comments >= 2, `events: a quiet stream carries a heartbeat comment (got ${s.comments})`);
  // a write by a process that is not the server: seen by the fallback tick or the watcher, without a request
  const n = s.events.length;
  core.runTaskAdd({ project: 'web', text: 'Written under the stream', by: 'seed' });
  ok(await s.wait(e => e.kanban && e.kanban.queued.some(t => t.text === 'Written under the stream'), 3000, n), 'events: a write made beside the server reaches the stream');
  s.close();
  await sleep(150);
  const comments = s.comments;
  await sleep(400);
  ok(s.comments === comments, 'events: after the last reader leaves nothing is written to it');
  // the server is still the server for plain requests, and can be closed without a hanging timer
  ok((await get(port, '/api/kanban')).code === 200, 'events: in-process, the plain endpoints answer');
  await new Promise(r => { server.close(r); if (server.closeAllConnections) server.closeAllConnections(); });
  core.setHubBase(T0); core.ensureHubDirs();
}

// ── many tenants on one server: each stream carries its own workspace and nothing else ──
{
  const H = mktmp();
  const TA = 'tenant-alpha-token-0001', TB = 'tenant-bravo-token-0002', TN = 'tenant-never-seen-0003';
  const dirOf = (t) => path.join(H, 'tenants', core.tenantKey(t));
  for (const [t, text] of [[TA, 'Alpha seeded'], [TB, 'Bravo seeded']]) {
    fs.mkdirSync(dirOf(t), { recursive: true });
    core.setHubBase(dirOf(t)); core.ensureHubDirs();
    core.runTaskAdd({ project: 'p', text, by: 'seed' });
  }
  core.setHubBase(T0); core.ensureHubDirs();
  const { port } = await board({ HUBD_DIR: H, HUBD_TEAM_DIR: H, HUBD_MULTITENANT: '1' });

  const none = sse(port); await none.opened;
  ok(none.status === 401 && /open with \?t=/.test(none.body), `events (tenants): no token is refused (got ${none.status})`);
  const bad = sse(port, '?t=short'); await bad.opened;
  ok(bad.status === 401, `events (tenants): a token too short to be one is refused (got ${bad.status})`);

  const a = sse(port, `?t=${TA}`), b = sse(port, `?t=${TB}`), nv = sse(port, `?t=${TN}`);
  const [fa, fb, fn] = await Promise.all([a.wait(() => true), b.wait(() => true), nv.wait(() => true)]);
  ok(fa && fa.kanban.queued.map(t => t.text).join() === 'Alpha seeded', 'events (tenants): a token opens its own workspace');
  ok(fb && fb.kanban.queued.map(t => t.text).join() === 'Bravo seeded', 'events (tenants): and another opens its own');
  ok(fn && fn.initial && fn.kanban.queued.length === 0 && fn.kanban.inProgress.length === 0, 'events (tenants): a token with no workspace yet gets an empty board, not an error');

  // alpha moves: alpha hears it, bravo and the empty one do not
  const na = a.events.length, nb = b.events.length, nn = nv.events.length;
  core.setHubBase(dirOf(TA)); core.runTaskAdd({ project: 'p', text: 'Alpha only', by: 'seed' }); core.setHubBase(T0);
  ok(await a.wait(e => e.kanban && e.kanban.queued.some(t => t.text === 'Alpha only'), 4000, na), 'events (tenants): a change in one workspace reaches its stream');
  await sleep(900);
  ok(b.events.length === nb && nv.events.length === nn, 'events (tenants): and no other stream is sent anything for it');
  ok(!JSON.stringify(a.events).includes('Bravo') && !JSON.stringify(b.events).includes('Alpha'), 'events (tenants): no workspace ever carries another one\'s data');

  // the workspace that did not exist appears: its stream follows
  const nn2 = nv.events.length;
  fs.mkdirSync(dirOf(TN), { recursive: true });
  core.setHubBase(dirOf(TN)); core.ensureHubDirs(); core.runTaskAdd({ project: 'p', text: 'Born while watched', by: 'seed' }); core.setHubBase(T0);
  ok(await nv.wait(e => e.kanban && e.kanban.queued.some(t => t.text === 'Born while watched'), 8000, nn2), 'events (tenants): a workspace created while its stream is open is picked up');
  ok(!JSON.stringify(nv.events).includes('Alpha') && !JSON.stringify(nv.events).includes('Bravo'), 'events (tenants): without a word of the others');

  // two readers of one workspace share what it sends
  const a2 = sse(port, `?t=${TA}`);
  const f2 = await a2.wait(() => true);
  ok(f2 && f2.kanban.queued.map(t => t.text).sort().join() === 'Alpha only,Alpha seeded', 'events (tenants): a second reader of the same workspace sees the same board');
  for (const x of [a, b, nv, a2]) x.close();
}

done();
