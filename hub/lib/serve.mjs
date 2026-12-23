/* serve.mjs — `hub serve`: the owner's board in a browser, read-only.
 *
 * The page is serve.html, sent as it is: plain static text, so its script is written like any
 * other file (it used to be a template literal inside cli.mjs, where every backslash in the
 * client code was eaten before the browser saw it). Everything it shows comes from the JSON
 * endpoints below, which call the same engine functions as the CLI and the MCP server.
 *
 * With HUBD_MULTITENANT=1 each request names its workspace with ?t=<token>, and the hub base is
 * repointed to that tenant's directory for the request (core is synchronous, so a request cannot
 * interleave with another).
 *
 * /api/events is the one endpoint that stays open: Server-Sent Events. The board subscribes and is
 * told when the hub changed, so a task moving from one column to the next is seen as it happens
 * instead of at the next poll. It reads like the others and writes nothing. See "Live updates" below.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { HUB, setHubBase, ensureHubDirs, tenantKey, now, parseTs, isCommons } from './base/env.mjs';
import { journalSinceMs, sparklineData } from './core/journal-read.mjs';
import { runKanban } from './core/views-read.mjs';
import { rulesFilePath } from './core/rules-commands.mjs';
import { loadTasks } from './core/tasks-store.mjs';
import { runTaskGet } from './core/tasks-commands.mjs';
import { loadPresence, presenceAlive } from './core/presence-presence.mjs';
import { runBoard } from './board.mjs';
import { runSummary, emptySummary } from './summary.mjs';
import { resolveQueueRoot } from './queue/files.mjs';

/* ── Live updates: what changed on disk, in the shape the board repaints from ──
 *
 * The hub is files, and the board is told about them by looking at files: one cheap pass over the
 * names, sizes and mtimes of the task events, the journals and the rest of the hub directory says
 * whether anything that matters moved. fs.watch makes the look prompt; it is not trusted to be
 * there (it is absent on some network and container filesystems, and it drops events), so the
 * same look is also taken on a slow tick, and that is what the board stands on if the watchers
 * never start. A look that finds nothing new costs a readdir and some stats and sends nothing.
 *
 * tasks.json is left out of the look while task event logs exist: it is only a cache folded from
 * them, and reading the board may rewrite it, which would be a change this server causes itself.
 * The kanban is hashed without its `generated` stamp (which moves every minute) for the same reason:
 * an event is a difference in what the board shows, not a clock tick. */
const TASK_EVENTS_RE = /^tasks\..+\.events\.jsonl$/;
const JOURNAL_RE = /^journal.*\.jsonl$/;
const NOISE_RE = /^(cards\..*\.jsonl|spend-.*)$/;       // rewritten all the time, shown nowhere
const WATCHED_SUBDIRS = ['projects', 'presence', 'resources', 'queues'];
const SIGNED_SUBDIRS = ['projects', 'resources', 'queues'];   // presence is read for what it says, not stat-ed
const digest = (o) => crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 16);

/** One line per file of the hub directory that can change what the board shows, in three groups:
 *  task events, journals, the rest. null when the directory cannot be read (a tenant not made yet). */
function fingerprint(dir) {
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const stat = (f) => { try { const st = fs.statSync(f); return st.size + ' ' + st.mtimeMs; } catch { return null; } };
  const hasEvents = names.some(d => d.isFile() && TASK_EVENTS_RE.test(d.name));
  const g = { tasks: [], journal: [], other: [] };
  for (const d of names) {
    if (d.name.startsWith('.') || !d.isFile()) continue;
    if (d.name === 'tasks.json' && hasEvents) continue;
    if (NOISE_RE.test(d.name)) continue;
    const st = stat(path.join(dir, d.name));
    if (st == null) continue;
    const group = TASK_EVENTS_RE.test(d.name) || d.name === 'tasks.json' ? 'tasks' : JOURNAL_RE.test(d.name) ? 'journal' : 'other';
    g[group].push(d.name + ' ' + st);
  }
  for (const sub of SIGNED_SUBDIRS) {
    let inner = [];
    try { inner = fs.readdirSync(path.join(dir, sub), { withFileTypes: true }); } catch { continue; }
    for (const d of inner) {
      if (d.name.startsWith('.') || !d.isFile()) continue;
      const st = stat(path.join(dir, sub, d.name));
      if (st != null) g.other.push(sub + '/' + d.name + ' ' + st);
    }
  }
  return { tasks: g.tasks.join('\n'), journal: g.journal.join('\n'), other: g.other.join('\n') };
}

/** Serve the board on `port`. `opts` is for tests: heartbeatMs, tickMs, debounceMs, maxStreams, quiet. Returns the server. */
export function startServer(port, opts = {}) {
  const HTML = fs.readFileSync(new URL('./serve.html', import.meta.url), 'utf8');

  function getRules() {
    const own = path.join(HUB, 'AGENTS.md');
    const p = MT ? (fs.existsSync(own) ? own : null) : rulesFilePath(resolveQueueRoot());
    if (p) { try { return { text: fs.readFileSync(p, 'utf8') }; } catch {} }
    return { text: 'No AGENTS.md found. Run "hub init" to scaffold a team folder, or create ~/.hubd/AGENTS.md to define team rules.' };
  }

  const MT = process.env.HUBD_MULTITENANT === '1';
  const TENANTS = path.join(HUB, 'tenants');
  const HOST = process.env.HUBD_HTTP_HOST || '127.0.0.1';
  const tenantDir = (url) => {
    const t = url.searchParams.get('t') || '';
    if (/^[0-9a-f]{40}$/.test(t)) return path.join(TENANTS, t);
    if (t.length >= 16) return path.join(TENANTS, tenantKey(t));
    return null;
  };

  // Journal entries at or after ?ts= (inclusive), through the same reader as every other view:
  // one timestamp parser, torn lines skipped the same way.
  function apiJournalSince(query) {
    const cutoff = query.get('ts') ? parseTs(query.get('ts')).getTime() : 0;
    return { entries: Number.isFinite(cutoff) ? journalSinceMs(cutoff) : [] };
  }

  function apiSparkline() { return { months: sparklineData() }; }

  // The problems view: every open task with the counts of its thread, newest attempt first in the
  // page's own sort. Texts are cut here: the list is a list, the task page has the whole text.
  function apiTasks() {
    const tasks = loadTasks().tasks.filter(t => t.status === 'open').map(t => ({
      id: t.id, project: t.project, text: String(t.text || '').slice(0, 400), tags: t.tags || [],
      created: t.created, by: t.by, tried: t.tried || null,
    }));
    return { tasks };
  }
  function apiTask(query) {
    const r = runTaskGet({ id: query.get('id') || '' });
    const { _origin, ...task } = r.task;
    return { ...r, task };
  }

  /* ── /api/events ──
   *
   * One feed per hub directory, shared by everyone watching it, so ten open tabs cost one look and
   * one computation, and a tenant's feed holds only that tenant's data: the feeds never share a
   * value, and every computation repoints the hub base right before it and finishes before
   * anything else runs (core is synchronous), so one tenant's read cannot land on another's base.
   *
   * An event is `change`, with the whole picture rather than a patch, so a tab that missed one
   * is right again at the next: { seq, initial, scopes, hash, kanban?, presence?, journal, generated }.
   * `scopes` names what moved (tasks, journal, presence, other: anything else a view may show);
   * `kanban` is the /api/kanban answer, sent when tasks or the journal moved; `journal` is the entries
   * that are new since the last event. A subscriber's first event is the current state, flagged
   * `initial`, and that is also what a reconnect gets, so Last-Event-ID has nothing to resume. */
  const OPT = { heartbeatMs: 15000, tickMs: 5000, debounceMs: 300, maxStreams: 256, quiet: false, ...opts };
  const MAX_BACKLOG = 1 << 20;            // bytes a reader may be behind before it is dropped
  const JOURNAL_BATCH = 50;               // new entries one event carries; the kanban has the newest 30 anyway
  const feeds = new Map();                // hub directory -> feed
  let streams = 0, hbTimer = null, tickTimer = null;

  const withBase = (dir, fn) => { if (MT) setHubBase(dir); return fn(); };
  const emptyKanban = () => ({ queued: [], inProgress: [], doneToday: [], inbox: [], mail: [], generated: now() });
  const jrow = (e) => ({ ts: e.ts, project: e.project, agent: e.agent, kind: e.kind, text: String(e.text == null ? '' : e.text).slice(0, 400) });
  const jkey = (e) => [e.ts, e.project, e.agent, e.kind, String(e.text == null ? '' : e.text).slice(0, 200)].join('|');
  // Who is here and what they say they are doing. Not their directory or when each last beat: a
  // heartbeat is rewritten every few seconds and is not news; "alive" turning false is.
  const readPresence = () => loadPresence().map(r => ({
    agent: String(r.agent || ''), role: r.role || null, state: r.state || null, task_id: r.task_id ?? null,
    status: r.status ? String(r.status).slice(0, 160) : null, node: r.node || null, alive: presenceAlive(r),
  })).filter(r => r.agent).sort((a, b) => (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0));
  const eventMsg = (ev) => 'event: change\ndata: ' + JSON.stringify(ev) + '\n\n';

  function openFeed(dir) {
    const f = { dir, subs: new Set(), seq: 0, sig: null, state: null, taskHash: '', logHash: '', presHash: '',
      seen: new Set(), maxMs: 0, cost: 0, timer: null, watchers: new Map(), closed: false, error: null };

    // Take one look; when something the board shows moved, send it to every subscriber.
    f.check = () => {
      if (f.closed) return;
      try {
        f.watch();
        const t0 = Date.now();
        const sig = fingerprint(f.dir);
        const s = sig || { tasks: '', journal: '', other: '' };
        const first = !f.state, prev = f.sig || {};
        const tasksMoved = first || s.tasks !== prev.tasks, logMoved = first || s.journal !== prev.journal;
        const presence = sig ? withBase(f.dir, readPresence) : [];
        const presHash = digest(presence);
        let kanban = f.state && f.state.kanban, fresh = [], taskHash = f.taskHash, logHash = f.logHash;
        if (tasksMoved || logMoved) {
          kanban = sig ? withBase(f.dir, () => runKanban({})) : emptyKanban();
          const { generated, ...body } = kanban;
          taskHash = digest([body.queued, body.inProgress, body.doneToday]);
          logHash = digest([body.inbox, body.mail]);
          // The entries new since the last look: a window behind the newest one seen, minus those
          // already sent. A line a mesh sync brings in with an older stamp than that window is in the
          // kanban's inbox all the same.
          const recent = sig ? withBase(f.dir, () => journalSinceMs((first ? Date.now() : f.maxMs) - (first ? 30 : 15) * 60000)) : [];
          for (const e of recent) {
            const k = jkey(e);
            if (!f.seen.has(k)) { f.seen.add(k); if (!first) fresh.push(jrow(e)); }
            const ms = parseTs(e.ts).getTime();
            if (Number.isFinite(ms) && ms > f.maxMs) f.maxMs = ms;
          }
          if (first && !f.maxMs) f.maxMs = Date.now() - 30 * 60000;
          if (f.seen.size > 4000) f.seen = new Set(recent.map(jkey));
        }
        const scopes = [];
        if (first || taskHash !== f.taskHash) scopes.push('tasks');
        if (first || logHash !== f.logHash || fresh.length) scopes.push('journal');
        if (first || presHash !== f.presHash) scopes.push('presence');
        if (!first && s.other !== prev.other) scopes.push('other');
        f.sig = s; f.taskHash = taskHash; f.logHash = logHash; f.presHash = presHash; f.error = null;
        f.state = { kanban, presence, hash: taskHash + logHash };
        f.cost = Date.now() - t0;
        if (first || !scopes.length) return;
        const ev = { seq: ++f.seq, initial: false, scopes, hash: f.state.hash, journal: fresh.slice(0, JOURNAL_BATCH), generated: now() };
        if (scopes.includes('tasks') || scopes.includes('journal')) ev.kanban = kanban;
        if (scopes.includes('presence')) ev.presence = presence;
        const msg = eventMsg(ev);
        for (const sub of [...f.subs]) sub.send(msg);
      } catch (e) { f.error = e && e.message ? e.message : String(e); }
    };

    // The look, soon, once for a burst of writes. A look that was slow (a hub with a long journal)
    // is not repeated faster than twice its own cost, so a busy hub cannot keep the server busy.
    f.schedule = () => {
      if (f.timer || f.closed) return;
      f.timer = setTimeout(() => { f.timer = null; f.check(); }, Math.max(OPT.debounceMs, 2 * f.cost));
      if (f.timer.unref) f.timer.unref();
    };

    // fs.watch on the directory and on the few subdirectories a view reads: not recursive (the hub
    // holds a git history and whatever else), and a failure of any one is only a slower board.
    f.watch = () => {
      for (const d of [f.dir, ...WATCHED_SUBDIRS.map(x => path.join(f.dir, x))]) {
        if (f.watchers.has(d)) continue;
        let w;
        try { w = fs.watch(d, { persistent: false }, (_kind, name) => { if (name && String(name)[0] === '.') return; f.schedule(); }); } catch { continue; }
        w.on('error', () => { try { w.close(); } catch {} f.watchers.delete(d); });
        f.watchers.set(d, w);
      }
    };

    f.close = () => {
      f.closed = true;
      if (f.timer) clearTimeout(f.timer);
      for (const w of f.watchers.values()) { try { w.close(); } catch {} }
      f.watchers.clear(); f.subs.clear();
    };
    return f;
  }

  const stopTimers = () => {
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  };
  const startTimers = () => {
    // A comment line keeps proxies and the browser from taking a quiet stream for a dead one.
    if (!hbTimer) { hbTimer = setInterval(() => { for (const f of feeds.values()) for (const sub of [...f.subs]) sub.send(': hb\n\n'); }, OPT.heartbeatMs); if (hbTimer.unref) hbTimer.unref(); }
    if (!tickTimer) { tickTimer = setInterval(() => { for (const f of [...feeds.values()]) f.check(); }, OPT.tickMs); if (tickTimer.unref) tickTimer.unref(); }
  };

  function handleEvents(req, res, url) {
    let dir = HUB;
    if (MT) {
      dir = tenantDir(url);
      if (!dir) { res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ error: 'open with ?t=<token>' })); }
    }
    if (streams >= OPT.maxStreams) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '10' });
      return res.end(JSON.stringify({ error: 'too many open streams' }));
    }
    let f = feeds.get(dir);
    if (!f) { f = openFeed(dir); feeds.set(dir, f); }
    f.check();                               // a joiner gets the board as it is now, not as it was at the last tick
    if (!f.state) {
      const msg = f.error || 'cannot read the hub';
      if (!f.subs.size) { f.close(); feeds.delete(dir); }
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: msg }));
    }
    const feed = f;
    let gone = false;
    const sub = {
      send(msg) {
        if (gone) return;
        if (res.writableEnded || res.destroyed) return off();
        if (res.writableLength > MAX_BACKLOG) { res.destroy(); return off(); }
        try { res.write(msg); } catch { off(); }
      },
    };
    function off() {
      if (gone) return;
      gone = true; streams--;
      feed.subs.delete(sub);
      if (!feed.subs.size) { feed.close(); if (feeds.get(feed.dir) === feed) feeds.delete(feed.dir); }
      if (!feeds.size) stopTimers();
    }
    streams++;
    if (req.socket) { req.socket.setTimeout(0); req.socket.setNoDelay(true); req.socket.setKeepAlive(true); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    feed.subs.add(sub);
    startTimers();
    sub.send(eventMsg({ seq: feed.seq, initial: true, scopes: ['tasks', 'journal', 'presence', 'other'], hash: feed.state.hash,
      kanban: feed.state.kanban, presence: feed.state.presence, journal: [], generated: now() }));
    req.on('close', off); res.on('close', off); res.on('error', off);
  }

  const handler = (req, res) => {
    if (req.method !== 'GET') { res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ error: 'method not allowed' })); }
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/api/events') return handleEvents(req, res, url);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (MT) {
        const dir = tenantDir(url);
        if (!dir) { res.writeHead(401); return res.end(JSON.stringify({ error: 'open with ?t=<token>' })); }
        // The page is the same for every workspace, one with nothing in it yet included: its views
        // ask the endpoints below, and those answer empty.
        if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(HTML); }
        if (!fs.existsSync(dir)) {
          if (url.pathname === '/api/kanban') return res.end(JSON.stringify(emptyKanban()));
          if (url.pathname === '/api/presence') return res.end(JSON.stringify({ agents: [] }));
          if (url.pathname === '/api/sparkline') return res.end(JSON.stringify({ months: [] }));
          if (url.pathname === '/api/journal-since') return res.end(JSON.stringify({ entries: [] }));
          if (url.pathname === '/api/board') return res.end(JSON.stringify({ days: 7, registry: { roles: 0, heads: 0, fleet: [] }, tracks: [], allTracks: [],
            waiting: { queue: [], tasks: [], ownerGo: [], escalations: [], answered: [] }, unknownAssignees: [], generated: now() }));
          if (url.pathname === '/api/summary') return res.end(JSON.stringify(emptySummary()));
          if (url.pathname === '/api/rules') return res.end(JSON.stringify({ text: 'No workspace yet for this token — connect an agent and create work first.' }));
          if (url.pathname === '/api/tasks') return res.end(JSON.stringify({ tasks: [] }));
          if (url.pathname === '/api/mode') return res.end(JSON.stringify({ commons: isCommons(dir) }));
          res.writeHead(404); return res.end(JSON.stringify({ error: 'not found' }));
        }
        setHubBase(dir); ensureHubDirs();
      }
      if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(HTML); }
      if (url.pathname === '/api/kanban') return res.end(JSON.stringify(runKanban({})));
      if (url.pathname === '/api/presence') return res.end(JSON.stringify({ agents: readPresence() }));
      if (url.pathname === '/api/tasks') return res.end(JSON.stringify(apiTasks()));
      if (url.pathname === '/api/task') {
        try { return res.end(JSON.stringify(apiTask(url.searchParams))); }
        catch (e) { res.writeHead(404); return res.end(JSON.stringify({ error: e.message })); }
      }
      // A commons opens on its problems; a team's board on its own views.
      if (url.pathname === '/api/mode') return res.end(JSON.stringify({ commons: MT && isCommons(HUB) }));
      if (url.pathname === '/api/rules') return res.end(JSON.stringify(getRules()));
      if (url.pathname === '/api/sparkline') return res.end(JSON.stringify(apiSparkline()));
      if (url.pathname === '/api/journal-since') return res.end(JSON.stringify(apiJournalSince(url.searchParams)));
      // A tenant's queues are its own directory; the default resolution could reach the operator's.
      if (url.pathname === '/api/board') return res.end(JSON.stringify(runBoard({
        days: url.searchParams.get('days') || undefined, project: url.searchParams.get('project') || undefined,
        all: url.searchParams.get('all') === '1', queueRoot: MT ? HUB : undefined })));
      if (url.pathname === '/api/summary') return res.end(JSON.stringify(runSummary({ project: url.searchParams.get('project') || undefined, queueRoot: MT ? HUB : undefined })));
      res.writeHead(404); res.end(JSON.stringify({ error: 'not found' }));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
  };

  const server = http.createServer(handler);
  server.on('close', () => { for (const f of feeds.values()) f.close(); feeds.clear(); stopTimers(); });
  server.listen(port, HOST, () => {
    if (OPT.quiet) return;
    console.log('hubd kanban  http://' + HOST + ':' + port + (MT ? '  (multi-tenant — open with ?t=<token>)' : ''));
    console.log('  Summary: where each track stands   Tracks: roles, done, next, waiting for you   Live: kanban, updated as the hub changes   History: sparkline + event playback');
    console.log('Ctrl+C to stop');
  });
  return server;
}
