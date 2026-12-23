/* sessions.mjs — `hub sessions ingest`: what an agent client's own database says its sessions did
 * and cost, one ledger line per session, for `hub stats` to bind to tasks. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonProject } from './core/cards-read.mjs';
import { HUB, JOURNAL_NODE } from './base/env.mjs';
import { nodeKey } from './core/presence-presence.mjs';
import { readDir, readText, rotateSegment, shareMode, withLock } from './base/fs.mjs';
import { appendWhole } from './base/fs.mjs';
import { coldDir, coldMissing } from './cold.mjs';

/* ── The ledger ──
 *
 * The hub knew who did what, and what it cost only when a caller said so (hub_usage_add). The
 * client knows exactly: opencode keeps every session in a sqlite database, each step with its
 * five token counts and its price, each tool call with its input and output, and each message a
 * role received, the orders from the hub's queues among them. So the hub reads that database and
 * keeps, per session, the facts that do not depend on any other session: when it ran, under which
 * role, the orders it received, the steps it took by model, and the tasks it closed. Which task a
 * step worked on depends on the sessions before it, so that is computed when the ledger is read
 * (stats.mjs), and a change to the rule never needs the database again.
 *
 * Nothing a session said is kept: no prompt, no answer, no tool output. Texts are read for the
 * queue headers in them and hashed to tell a repeated call; the rest of every row is dropped as it
 * is read. A database is opened read-only.
 *
 * ledger.<node>.jsonl, one writer per node and append-only, like the journal, and mesh-synced: the
 * cost of a fleet is a question for the whole fleet. A session that changed since it was taken in
 * is appended again, whole; the reader keeps the version with the newest `v`.
 *
 * In segments, as the journal is (task 397): the file is closed at the segment size and renamed
 * ledger.<node>-<YYYY-MM>[.N].jsonl, never written again. One file grew to 129 MB, taken in after
 * every role's turn, and each of its 78 commits a day was a new blob of the whole file: 7 GB a day
 * of a sync for a few hundred kilobytes of change.
 *
 * Closed segments can be moved into HUB/cold (cold.mjs); the ledger is both directories. */
export const LEDGER_RE = /^ledger\..+\.jsonl$/;
/* The reader's version: a line read by an older reader lacks what a newer one keeps (2: the
 * branches and commits a step touched, the role from the loop's marker, orders read from a queue
 * call; 3: those orders read from the JSON the hub's server answers with; 4: the tasks a step's hub
 * calls named), and its session is read again when its database is next taken in. */
export const READER = 4;
export function ledgerFile() { return path.join(HUB, `ledger.${JOURNAL_NODE}.jsonl`); }
export function ledgerFiles() {
  return [coldDir(), HUB].flatMap(dir => readDir(dir).filter(f => LEDGER_RE.test(f)).sort().map(f => path.join(dir, f)));
}

/** Every session in the ledger, its newest version only, oldest first. */
export function readLedger() {
  const best = new Map();
  for (const f of ledgerFiles()) {
    const raw = readText(f) ?? '';
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      if (!r || typeof r.id !== 'string') continue;
      const cur = best.get(r.id);
      if (!cur || r.v > cur.v) best.set(r.id, r);
    }
  }
  return [...best.values()].sort((a, b) => a.t0 - b.t0 || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/* ── Reading a client's rows ──
 * opencode's tables: session (one row, totals included), message and part, each with a JSON
 * `data`. A message's data says its role, agent, model and error; a part is a step's start or
 * finish (tokens and cost), a tool call (tool, input, output), reasoning or text. */
const json = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v); } catch { return {}; } };
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

/* A queue block's header as queueSend writes it, wherever it sits in a message: a role's loop
 * hands the block over with its header, and several blocks can arrive in one message. */
const HEADER_RE = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from ([^\n·]+?)(?: · id ((?:[a-z0-9_-]+-)?\d+))?((?: · task #[^\s·]+)+)?\s*$/gm;
export function ordersIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(HEADER_RE)) {
    if (!m[3]) continue;
    for (const r of m[3].matchAll(/task #([^\s·]+)/g)) {
      out.push({ ref: r[1].replace(/[,;.]+$/, ''), from: m[1].trim(), ...(m[2] ? { block: m[2] } : {}) });
    }
  }
  return out;
}

/* A hub tool as the client names it: opencode prefixes an MCP tool with its server's name, so
 * hub_report arrives as "hubd_hub_report", or as whatever the server was called there. */
const hubTool = (name) => { const m = /(?:^|_)hub_([a-z_]+)$/.exec(String(name || '')); return m ? m[1] : null; };

/* The work a call touched, as names only: the task branches it named (`task/<slug>`, the fleet's
 * branch for a task) and the commits git said it made or pushed. A head's decision names a branch
 * or a commit far more often than a task id, and this is how the stats find the attempt it judged. */
const BRANCH_RE = /(?:^|[^\w/.-])(task\/[A-Za-z0-9._-]*[A-Za-z0-9])/g;
const COMMIT_RE = /^\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\]/gm;     // git commit
const PUSH_RE = /\b[0-9a-f]{7,40}\.\.\.?([0-9a-f]{7,40})\s+(\S+)\s+->/g;          // git push
const CAP = 8;
export function workOf(input, output) {
  const br = new Set(), sha = new Set();
  const inp = typeof input === 'string' ? input : JSON.stringify(input ?? null);
  for (const m of inp.matchAll(BRANCH_RE)) if (br.size < CAP) br.add(m[1]);
  const out = String(output || '');
  for (const m of out.matchAll(COMMIT_RE)) { if (sha.size < CAP) sha.add(m[2].slice(0, 7)); if (/^task\//.test(m[1]) && br.size < CAP) br.add(m[1]); }
  for (const m of out.matchAll(PUSH_RE)) { if (sha.size < CAP) sha.add(m[1].slice(0, 7)); if (/^task\//.test(m[2]) && br.size < CAP) br.add(m[2]); }
  return { ...(br.size ? { br: [...br] } : {}), ...(sha.size ? { sha: [...sha] } : {}) };
}

/** One part, down to what the ledger needs. */
export function thinPart(row) {
  const d = json(row.data);
  const p = { id: String(row.id), msg: String(row.message_id), at: num(row.time_created), type: d.type };
  if (d.type === 'step-finish') {
    const t = d.tokens || {};
    p.tok = [num(t.input), num(t.output), num(t.reasoning), num(t.cache && t.cache.read), num(t.cache && t.cache.write)];
    p.cost = num(d.cost);
  } else if (d.type === 'tool') {
    const st = d.state || {};
    thinTool(p, { tool: d.tool, input: st.input, output: st.output, ok: st.status === 'completed', end: st.time && st.time.end });
  } else if (d.type === 'text') thinText(p, d.text);
  return p;
}

/* What every client's tool call and text come down to; each client's reader fills these in. */
export function thinTool(p, { tool, input, output, ok, end }) {
  p.type = 'tool';
  p.tool = String(tool || '');
  const out = typeof output === 'string' ? output : JSON.stringify(output ?? null);
  p.h = hash(p.tool + '\0' + JSON.stringify(input ?? null) + '\0' + out);
  const ht = hubTool(p.tool);
  Object.assign(p, workOf(input, out));
  if (ht && input && typeof input === 'object') { const w = input.agent || input.by; if (typeof w === 'string' && w) p.who = w; }
  if (ht && ok) {
    const inp = (input && typeof input === 'object') ? input : {}, o = json(out);
    p.hub = ht;
    if (inp.project || o.project) p.project = String(inp.project || o.project);
    // what the hub closed: hub_report says it in `done`; hub_task_update in the task it returns
    if (ht === 'report' && Array.isArray(o.done)) p.closed = o.done.map(String);
    if (ht === 'task_update' && inp.status === 'done' && o.ok) p.closed = [String((o.task && o.task.id) || inp.id)];
    if (end) p.at = num(end);
    // a role that reads its own queue is handed its orders in the call's answer
    // (the server answers with JSON: the blocks are in its strings, not in its escaped text)
    if (ht === 'queue_wait' || ht === 'queue_wait_all') { const q = ordersIn(stringsIn(o).join('\n') || out); if (q.length) p.orders = q; }
    const t = touched(ht, inp);
    if (t.length) p.touch = t;
  }
  return p;
}
/* The tasks a hub call works on, as the caller named them: a head reviewing, a role claiming
 * work or reporting on it is working on that task whether or not an order said so (task 409: two
 * thirds of the fleet's tokens were bound to no task, most of them a head's or a long session's). */
const TOUCH_FIELD = { task_get: 'id', task_update: 'id', attempt: 'task', claim: 'task', heartbeat: 'task_id', queue_send: 'task', release: 'task' };
const REPORT_REF = /^\s*(?:DONE|VERDICT|ACCEPT|REJECT)\s*:?\s*#?((?:[a-z][a-z0-9]*-)*\d+)\b/gim;
function touched(ht, inp) {
  const out = new Set();
  const f = TOUCH_FIELD[ht];
  if (f && (typeof inp[f] === 'string' || typeof inp[f] === 'number') && String(inp[f]).trim()) out.add(String(inp[f]).replace(/^#/, '').trim());
  if (ht === 'claim' && typeof inp.area === 'string' && /^task:/.test(inp.area)) out.add(inp.area.slice(5));
  if (ht === 'report' && typeof inp.text === 'string') for (const m of inp.text.matchAll(REPORT_REF)) out.add(m[1]);
  return [...out].slice(0, CAP);
}
const stringsIn = (v, out = []) => {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsIn(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) stringsIn(x, out);
  return out;
};
export function thinText(p, text) {
  p.type = 'text';
  const o = ordersIn(text);
  if (o.length) p.orders = o;
  const r = roleMarker(text);
  if (r) p.role = r;
  return p;
}

/* The role a fleet loop names at the head of a session's first message: "[role: <name>" (or the
 * Russian word the fleet's loops write). A database several roles share is told apart by it. */
const ROLE_RE = /^\s*\[(?:role|\u0440\u043e\u043b\u044c):\s*([A-Za-z0-9][\w.-]*)/iu;
export const roleMarker = (text) => { const m = ROLE_RE.exec(String(text || '')); return m ? m[1] : null; };
// the agents a client runs when no role named its own: they say nothing about whose work it is
const GENERIC_AGENTS = new Set(['build', 'plan', 'general', 'explore', 'default', 'main']);

/** One message, down to what the ledger needs. */
export function thinMessage(row) {
  const d = json(row.data);
  const model = d.role === 'assistant' ? [d.providerID, d.modelID] : [d.model && d.model.providerID, d.model && d.model.modelID];
  return {
    id: String(row.id), at: num(row.time_created), role: d.role || null, agent: d.agent || d.mode || null,
    model: model[1] ? (model[0] ? model[0] + '/' : '') + model[1] : null, error: !!d.error,
  };
}

const byAt = (a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A session's ledger line, from its session row and its thinned messages and parts. */
export function summarizeSession(s, msgs, parts, { node, db, role: given = null }) {
  msgs = msgs.slice().sort(byAt);
  const partsOf = new Map();
  for (const p of parts) { if (!partsOf.has(p.msg)) partsOf.set(p.msg, []); partsOf.get(p.msg).push(p); }
  for (const l of partsOf.values()) l.sort(byAt);

  const log = [];
  let seg = null, project = null, run = { h: null, n: 0 }, pending = { ids: [], at: 0 };
  const flush = () => {
    if (seg && (seg.steps || seg.tools || seg.errors)) {
      const { work, ...g } = seg;
      if (work && work.br.size) g.br = [...work.br].sort().slice(0, 2 * CAP);
      if (work && work.sha.size) g.sha = [...work.sha].sort().slice(0, 2 * CAP);
      if (work && work.touch.size) g.touch = [...work.touch].sort().slice(0, 2 * CAP);
      log.push({ seg: g });
    }
    seg = null;
  };
  const segOf = (model, at) => {
    if (!seg || seg.model !== model) {
      flush();
      seg = { model, t0: at, t1: at, steps: 0, tools: 0, invalid: 0, repeats: 0, errors: 0, tok: [0, 0, 0, 0, 0], paid: 0 };
    }
    if (!seg.work) seg.work = { br: new Set(), sha: new Set(), touch: new Set() };
    if (at > seg.t1) seg.t1 = at;
    return seg;
  };
  // A close takes effect after the step that made it: that step worked on the task it closed.
  const closeNow = () => { if (pending.ids.length) { flush(); log.push({ close: [...new Set(pending.ids)], at: pending.at }); pending = { ids: [], at: 0 }; } };
  let toolCalls = 0, orders = 0;
  // the role: the session's own agent, else the agent its first assistant message, or failing
  // that its first message, ran under
  // The role, most explicit first: what the caller said; the loop's "[role: ...]" in the first
  // message; the client's own agent unless it is one of its built-in ones; the name the session
  // wrote to the hub under; the built-in agent; the directory the session ran in.
  const clientAgent = s.agent || (msgs.find(m => m.role === 'assistant' && m.agent) || msgs.find(m => m.agent) || {}).agent || null;
  const firstUser = msgs.find(m => m.role === 'user');
  const marker = firstUser ? ((partsOf.get(firstUser.id) || []).find(p => p.role) || {}).role || null : null;
  const authors = new Map();
  for (const p of parts) if (p.who) authors.set(p.who, (authors.get(p.who) || 0) + 1);
  const author = [...authors.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).map(x => x[0])[0] || null;
  const dir = s.directory ? path.basename(String(s.directory)) : null;
  const agent = given || marker || (clientAgent && !GENERIC_AGENTS.has(clientAgent) ? clientAgent : null) || author || clientAgent ||
    (dir && !/^tmp[._]/i.test(dir) ? dir : null);
  for (const m of msgs) {
    const ps = partsOf.get(m.id) || [];
    if (m.role === 'user') {
      closeNow();
      const o = ps.flatMap(p => p.orders || []);
      if (o.length) { flush(); log.push({ order: o, at: m.at }); orders++; }
      continue;
    }
    if (m.role !== 'assistant') continue;
    const model = m.model || 'unknown';
    if (m.error) segOf(model, m.at).errors++;
    for (const p of ps) {
      if (p.type === 'step-finish') {
        const g = segOf(model, p.at);
        g.steps++;
        for (let i = 0; i < 5; i++) g.tok[i] += p.tok[i];
        g.paid += p.cost;
        for (const b of p.br || []) g.work.br.add(b);
        closeNow();
      } else if (p.type === 'tool') {
        const g = segOf(model, p.at);
        g.tools++; toolCalls++;
        for (const b of p.br || []) g.work.br.add(b);
        for (const h of p.sha || []) g.work.sha.add(h);
        for (const t of p.touch || []) g.work.touch.add(t);
        if (p.tool === 'invalid') g.invalid++;
        // a run of the same call with the same result: from the third on, each one is waste,
        // and the second with it
        if (p.h === run.h) { run.n++; if (run.n === 3) g.repeats += 2; else if (run.n > 3) g.repeats++; }
        else run = { h: p.h, n: 1 };
        if (p.project && !project) project = p.project;
        if (p.closed && p.closed.length) { pending.ids.push(...p.closed); pending.at = p.at; }
        if (p.orders && p.orders.length) { closeNow(); flush(); log.push({ order: p.orders, at: p.at }); orders++; }
      } else if (p.br || p.sha) {
        const g = segOf(model, p.at);
        for (const b of p.br || []) g.work.br.add(b);
        for (const h of p.sha || []) g.work.sha.add(h);
      }
    }
    closeNow();
  }
  flush();
  for (const e of log) if (e.seg) e.seg.paid = Math.round(e.seg.paid * 1e9) / 1e9;
  const probe = !toolCalls && !orders && msgs.length <= 2;
  return {
    id: String(s.id), v: num(s.v ?? s.time_updated), rd: READER, ...(s.client ? { client: s.client } : {}), node, db, agent: agent || null,
    parent: s.parent_id || null, project: project ? canonProject(project) : null,
    t0: num(s.time_created), t1: num(s.time_updated), kind: probe ? 'probe' : 'work', msgs: msgs.length,
    tot: [num(s.tokens_input), num(s.tokens_output), num(s.tokens_reasoning), num(s.tokens_cache_read), num(s.tokens_cache_write)],
    paid: Math.round(num(s.cost) * 1e9) / 1e9,
    log,
  };
}

/* ── Sources ── */

/* node:sqlite came with Node 22.5 behind a flag and without one in 22.13; this package runs on 18.
 * An older Node is refused with the other way in: rows exported by whatever can read the file. */
async function openSqlite(file) {
  if (!fs.existsSync(file)) throw new Error(`--opencode ${file}: no such file`);
  let sqlite;
  const warn = process.emitWarning;
  process.emitWarning = (w, ...rest) => (/SQLite/i.test(String(w && w.message || w)) ? undefined : warn.call(process, w, ...rest));
  try { sqlite = await import('node:sqlite'); }
  catch { throw new Error(`--opencode needs node:sqlite, in Node 22.13 and later; this is Node ${process.versions.node}. Export the rows as JSONL ({"table": "session"|"message"|"part", "row": {...}}) and pass them with --rows.`); }
  finally { process.emitWarning = warn; }
  return new sqlite.DatabaseSync(file, { readOnly: true });
}

function* fromSqlite(db, wanted) {
  const sessions = db.prepare('SELECT * FROM session').all();
  const msgQ = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ?');
  const partQ = db.prepare('SELECT id, message_id, time_created, data FROM part WHERE session_id = ?');
  for (const s of sessions) {
    if (!wanted(s)) { yield { s, skip: true }; continue; }
    yield { s, msgs: msgQ.all(s.id).map(thinMessage), parts: partQ.all(s.id).map(thinPart) };
  }
}

function* fromRows(text, wanted) {
  const sessions = new Map(), msgs = new Map(), parts = new Map();
  const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  let n = 0;
  for (const l of text.split('\n')) {
    n++;
    if (!l.trim()) continue;
    let o; try { o = JSON.parse(l); } catch { throw new Error(`--rows: line ${n} is not JSON`); }
    const r = o && o.row;
    if (!r) continue;
    if (o.table === 'session') sessions.set(String(r.id), r);
    else if (o.table === 'message') push(msgs, String(r.session_id), thinMessage(r));
    else if (o.table === 'part') push(parts, String(r.session_id), thinPart(r));
  }
  for (const s of sessions.values()) {
    if (!wanted(s)) { yield { s, skip: true }; continue; }
    yield { s, msgs: msgs.get(String(s.id)) || [], parts: parts.get(String(s.id)) || [] };
  }
}

/* ── Clients that keep a session as a JSONL file: omp and Claude Code ──
 * A file is one session; its modification time is the version the ledger keeps, so a file not
 * touched since it was taken in is not even opened. Each reader turns the client's lines into the
 * thinned messages and parts above, and summarizeSession does the rest, the same for every client:
 * that is the one place a rule about sessions lives. */
function jsonlFiles(root) {
  const st = fs.statSync(root);
  if (st.isFile()) return [root];
  const out = [];
  const walk = (d, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && depth < 6) walk(f, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(f);
    }
  };
  walk(root, 0);
  return out;
}
/* A line at a time, never the whole file: one Claude Code session was 677 MB, past the longest
 * string the runtime holds. A tool's answer is cut down to what the ledger keeps as soon as it is
 * read, so what stays in memory is the thinned session, not its text. */
function eachLine(file, fn) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(4 << 20);
  let rest = [];
  const line = (b) => { if (!b.length) return; let o; try { o = JSON.parse(b.toString('utf8')); } catch { return; } fn(o); };
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      let from = 0;
      for (let i = buf.indexOf(10, 0); i !== -1 && i < n; i = buf.indexOf(10, from)) {
        const piece = buf.subarray(from, i);
        line(rest.length ? Buffer.concat([...rest, piece]) : piece);
        rest = []; from = i + 1;
      }
      if (from < n) rest.push(Buffer.from(buf.subarray(from, n)));
    }
    if (rest.length) line(Buffer.concat(rest));
  } finally { fs.closeSync(fd); }
}
const ms = (v) => (typeof v === 'number' ? v : Date.parse(v) || 0);
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text).join('\n') : '');
const argsOf = (v) => { if (typeof v !== 'string') return v ?? null; try { return JSON.parse(v); } catch { return v; } };
const emptyTotals = { tokens_input: 0, tokens_output: 0, tokens_reasoning: 0, tokens_cache_read: 0, tokens_cache_write: 0, cost: 0 };

/** omp: <role dir>/sessions/<cwd>/<time>_<id>.jsonl. The role is the directory above sessions/. */
export function ompSession(file, mtime) {
  const m = /[\\/]([^\\/]+)[\\/]sessions[\\/]/.exec(file);
  let head = null, n = 0, t0 = 0, last = 0;
  const msgs = [], parts = [], calls = new Map();
  eachLine(file, (o) => {
    const at = ms(o.timestamp);
    if (at && (!t0 || at < t0)) t0 = at;
    if (at > last) last = at;
    if (o.type === 'session' && !head) head = o;
    if (o.type !== 'message' || !o.message) return;
    const M = o.message;
    if (M.role === 'toolResult') {
      const c = calls.get(M.toolCallId);
      if (c) { calls.delete(M.toolCallId); c.p.at = at || c.p.at; thinTool(c.p, { tool: c.name, input: c.input, output: textOf(M.content), ok: !M.isError }); }
      return;
    }
    if (M.role !== 'user' && M.role !== 'assistant') return;
    const mid = `${String(++n).padStart(6, '0')}`;
    let k = 0;
    const pid = () => `${mid}:${String(++k).padStart(3, '0')}`;
    msgs.push({ id: mid, at, role: M.role, agent: null, model: M.role === 'assistant' && M.model ? (M.provider ? M.provider + '/' : '') + M.model : null,
      error: M.stopReason === 'error' || !!M.errorMessage });
    if (M.role === 'user') { const t = textOf(M.content); if (t) parts.push(thinText({ id: pid(), msg: mid, at }, t)); return; }
    const u = M.usage;
    if (u) parts.push({ id: pid(), msg: mid, at, type: 'step-finish', tok: [num(u.input), num(u.output), 0, num(u.cacheRead), num(u.cacheWrite)],
      cost: num(u.cost && u.cost.total) });
    for (const c of Array.isArray(M.content) ? M.content : []) {
      if (!c || c.type !== 'toolCall') continue;
      const p = { id: pid(), msg: mid, at };
      parts.push(p);
      calls.set(c.id, { p, name: c.name, input: argsOf(c.arguments ?? c.partialArgs) });
    }
  });
  for (const c of calls.values()) thinTool(c.p, { tool: c.name, input: c.input, output: '', ok: false });   // never answered
  const id = 'omp:' + ((head && head.id) || path.basename(file, '.jsonl').replace(/^.*_/, ''));
  for (const x of msgs) x.id = `${id}:${x.id}`;
  for (const p of parts) { p.msg = `${id}:${p.msg}`; p.id = `${id}:${p.id}`; }
  return { s: { id, client: 'omp', agent: m ? m[1] : null, directory: (head && head.cwd) || null, parent_id: null,
    time_created: (head && ms(head.timestamp)) || t0 || last, time_updated: last, v: mtime, ...emptyTotals }, msgs, parts };
}

/** Claude Code: <projects>/<cwd>/<session>.jsonl, and its subagents' files under <session>/subagents/. */
export function claudeSession(file, mtime) {
  const sub = /[\\/]([^\\/]+)[\\/]subagents[\\/]([^\\/]+)\.jsonl$/.exec(file);
  // an answer is written as several lines, one per block, under one message id; its usage grows
  const answers = new Map(), order = [], calls = new Map();
  let t0 = 0, last = 0, cwd = null, sessionId = null;
  eachLine(file, (o) => {
    const at = ms(o.timestamp);
    if (at && (!t0 || at < t0)) t0 = at;
    if (at > last) last = at;
    if (o.cwd && !cwd) cwd = o.cwd;
    if (o.sessionId && !sessionId) sessionId = o.sessionId;
    const M = o.message;
    if (!M) return;
    if (o.type === 'assistant' && M.id) {
      let a = answers.get(M.id);
      if (!a) { a = { at, model: M.model, tools: [], tok: [0, 0, 0, 0, 0], br: o.gitBranch, error: !!o.isApiErrorMessage }; answers.set(M.id, a); order.push({ k: 'a', id: M.id }); }
      for (const c of Array.isArray(M.content) ? M.content : []) {
        if (!c || c.type !== 'tool_use') continue;
        const p = { at };
        a.tools.push(p);
        calls.set(c.id, { p, name: c.name, input: c.input });
      }
      const u = M.usage || {};
      const t = [num(u.input_tokens), num(u.output_tokens), 0, num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens)];
      for (let i = 0; i < 5; i++) if (t[i] > a.tok[i]) a.tok[i] = t[i];
    } else if (o.type === 'user' && !o.isMeta) {
      if (Array.isArray(M.content)) for (const c of M.content) {
        if (!c || c.type !== 'tool_result') continue;
        const call = calls.get(c.tool_use_id);
        if (call) { calls.delete(c.tool_use_id); call.p.at = at || call.p.at; thinTool(call.p, { tool: call.name, input: call.input, output: textOf(c.content), ok: !c.is_error }); }
      }
      const t = textOf(M.content);
      if (t) order.push({ k: 'u', at, part: thinText({}, t) });
    }
  });
  for (const c of calls.values()) thinTool(c.p, { tool: c.name, input: c.input, output: '', ok: false });   // never answered
  const base = 'claude:' + (sessionId || (sub ? sub[1] : path.basename(file, '.jsonl')));
  const id = sub ? `${base}:${sub[2]}` : base;
  const msgs = [], parts = [];
  let n = 0;
  for (const e of order) {
    const mid = `${id}:${String(++n).padStart(6, '0')}`;
    let k = 0;
    const pid = () => `${mid}:${String(++k).padStart(3, '0')}`;
    if (e.k === 'u') { msgs.push({ id: mid, at: e.at, role: 'user', agent: null, model: null, error: false }); parts.push(Object.assign(e.part, { id: pid(), msg: mid, at: e.at })); continue; }
    const a = answers.get(e.id);
    if (a.model === '<synthetic>') continue;
    msgs.push({ id: mid, at: a.at, role: 'assistant', agent: null, model: a.model ? 'anthropic/' + a.model : null, error: a.error });
    const step = { id: pid(), msg: mid, at: a.at, type: 'step-finish', tok: a.tok, cost: 0 };
    if (/^task\//.test(String(a.br || ''))) step.br = [a.br];
    parts.push(step);
    for (const p of a.tools) parts.push(Object.assign(p, { id: pid(), msg: mid }));
  }
  return { s: { id, client: 'claude', agent: null, directory: cwd, parent_id: sub ? base : null, time_created: t0 || last, time_updated: last, v: mtime,
    ...emptyTotals }, msgs, parts };
}

/** Command Code: <projects>/<cwd>/<session>.jsonl, lines {type: session|message}; an answer is one
 * line with its model and usage beside the message, a tool's answer comes back in the next user line.
 * The .checkpoints.jsonl beside it is the client's undo log, not a session. */
export function commandcodeSession(file, mtime) {
  let head = null, n = 0, t0 = 0, last = 0;
  const msgs = [], parts = [], calls = new Map();
  eachLine(file, (o) => {
    const at = ms(o.timestamp);
    if (at && (!t0 || at < t0)) t0 = at;
    if (at > last) last = at;
    if (o.type === 'session' && !head) head = o;
    if (o.type !== 'message' || !o.message) return;
    const M = o.message, C = Array.isArray(M.content) ? M.content : [];
    if (M.role === 'user') for (const c of C) {
      if (!c || c.type !== 'tool_result') continue;
      const call = calls.get(c.tool_use_id);
      if (call) { calls.delete(c.tool_use_id); call.p.at = at || call.p.at; thinTool(call.p, { tool: call.name, input: call.input, output: textOf(c.content), ok: !c.is_error && !c.isError }); }
    }
    if (M.role !== 'user' && M.role !== 'assistant') return;
    const t = M.role === 'user' ? textOf(C.length ? C : M.content) : '';
    if (M.role === 'user' && !t) return;   // a line of tool answers only
    const mid = `${String(++n).padStart(6, '0')}`;
    let k = 0;
    const pid = () => `${mid}:${String(++k).padStart(3, '0')}`;
    msgs.push({ id: mid, at, role: M.role, agent: null, model: M.role === 'assistant' && o.model ? o.model : null, error: !!o.error });
    if (M.role === 'user') { parts.push(thinText({ id: pid(), msg: mid, at }, t)); return; }
    const u = o.usage;
    if (u) parts.push({ id: pid(), msg: mid, at, type: 'step-finish', tok: [num(u.inputTokens), num(u.outputTokens), 0, num(u.cacheReadTokens), num(u.cacheWriteTokens)],
      cost: num(u.costUsd) });
    for (const c of C) {
      if (!c || c.type !== 'tool_use') continue;
      const p = { id: pid(), msg: mid, at };
      parts.push(p);
      calls.set(c.id, { p, name: c.name, input: c.input });
    }
  });
  for (const c of calls.values()) thinTool(c.p, { tool: c.name, input: c.input, output: '', ok: false });   // never answered
  const id = 'commandcode:' + ((head && head.id) || path.basename(file, '.jsonl'));
  for (const x of msgs) x.id = `${id}:${x.id}`;
  for (const p of parts) { p.msg = `${id}:${p.msg}`; p.id = `${id}:${p.id}`; }
  return { s: { id, client: 'commandcode', agent: null, directory: (head && head.cwd) || null, parent_id: null,
    time_created: (head && ms(head.timestamp)) || t0 || last, time_updated: last, v: mtime, ...emptyTotals }, msgs, parts };
}

function* fromFiles(root, read, idOf, wanted) {
  for (const f of jsonlFiles(root)) {
    if (/\.checkpoints\.jsonl$/.test(f)) continue;   // Command Code's undo log beside a session
    const mtime = Math.floor(fs.statSync(f).mtimeMs);
    const id = idOf(f);
    if (id && !wanted({ id, v: mtime })) { yield { s: { id }, skip: true }; continue; }
    const r = read(f, mtime);
    if (!r.msgs.length) continue;
    yield wanted(r.s) ? r : { s: r.s, skip: true };
  }
}
// the id a file will have, known from its name, so an unchanged file is not read at all
const ompIdOf = (f) => { const m = /_([0-9a-f-]{8,})\.jsonl$/i.exec(f); return m ? 'omp:' + m[1] : null; };
const commandcodeIdOf = (f) => (/\.checkpoints\.jsonl$/.test(f) ? null : 'commandcode:' + path.basename(f, '.jsonl'));
const claudeIdOf = (f) => {
  const sub = /[\\/]([^\\/]+)[\\/]subagents[\\/]([^\\/]+)\.jsonl$/.exec(f);
  return sub ? `claude:${sub[1]}:${sub[2]}` : 'claude:' + path.basename(f, '.jsonl');
};

/** hub sessions ingest: read a client's sessions, append the new and the changed to the ledger. */
export async function runSessionsIngest(a = {}) {
  const given = ['opencode', 'rows', 'omp', 'claude', 'commandcode'].filter(k => a[k]);
  if (given.length !== 1) throw new Error('say where the sessions are, one of: --opencode <opencode.db>, --omp <sessions dir|file>, --claude <projects dir|file>, --commandcode <projects dir|file>, --rows <file|->');
  for (const k of ['omp', 'claude', 'commandcode']) if (a[k] && !fs.existsSync(a[k])) throw new Error(`--${k} ${a[k]}: no such file or directory`);
  const node = nodeKey(a.node || JOURNAL_NODE);
  const db = String(a.db || os.userInfo().username || 'default');
  const missing = coldMissing();
  if (missing) throw new Error(missing);
  const have = new Map();
  for (const r of readLedger()) have.set(r.id, (r.rd || 1) >= READER ? r.v : -1);
  const wanted = (s) => !(have.has(String(s.id)) && have.get(String(s.id)) >= num(s.v ?? s.time_updated));
  let src, handle = null;
  if (a.opencode) { handle = await openSqlite(a.opencode); src = fromSqlite(handle, wanted); }
  else if (a.omp) src = fromFiles(a.omp, ompSession, ompIdOf, wanted);
  else if (a.claude) src = fromFiles(a.claude, claudeSession, claudeIdOf, wanted);
  else if (a.commandcode) src = fromFiles(a.commandcode, commandcodeSession, commandcodeIdOf, wanted);
  else src = fromRows(a.rows === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(a.rows, 'utf8'), wanted);
  const out = [], counts = { sessions: 0, unchanged: 0, added: 0, updated: 0, probes: 0 };
  try {
    for (const { s, skip, msgs, parts } of src) {
      counts.sessions++;
      if (skip) { counts.unchanged++; continue; }
      const row = summarizeSession(s, msgs, parts, { node, db, role: a.role || null });
      out.push(row);
      have.has(row.id) ? counts.updated++ : counts.added++;
      if (row.kind === 'probe') counts.probes++;
    }
  } finally { if (handle) try { handle.close(); } catch {} }
  out.sort((x, y) => x.t0 - y.t0 || (x.id < y.id ? -1 : 1));
  if (out.length && !a.dry) {
    const f = ledgerFile();
    withLock(f, () => {
      rotateSegment(f, (ym, n) => path.join(HUB, `ledger.${JOURNAL_NODE}-${ym}${n > 1 ? '.' + n : ''}.jsonl`));
      appendWhole(f, out.map(r => JSON.stringify(r)).join('\n') + '\n');
    });
    shareMode(f);
  }
  return { ok: true, node, db, ...counts, written: a.dry ? 0 : out.length, dry: !!a.dry, file: a.dry ? null : ledgerFile() };
}
