// project.mjs — the data of the hub view: a read-only projection of the hub through the MCP tools
// it already has. Nothing here reads a hub file or writes one; `collect` asks the tools named in
// SOURCES and `project` reshapes what they answered into the one map the view reads as `data`.
// The view (hub.rfwtxt) is drawn by the client's renderer from its own widget set; this file only
// decides what goes into which slot.
//
//   const raw = await collect(call, 'atlas');      // call(name, args) -> the tool's JSON answer
//   const data = project(raw, { project: 'atlas', strings, nowMs });
//
// `node plugin/project.mjs --demo` writes a demo hub in a temp folder, runs both over it through
// the hub's own MCP server and prints the result: that is how fixtures/demo.json is made.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Every tool the view reads, with its arguments. All of them are reads; none moves a checkpoint
// (hub_whatsnew does, so "what's new" is the project's recent journal from hub_kanban instead).
export const SOURCES = [
  { key: 'status', tool: 'hub_status', args: () => ({}) },
  { key: 'tasks', tool: 'hub_task_list', args: (p) => ({ project: p, status: 'open', full: true }) },
  { key: 'kanban', tool: 'hub_kanban', args: (p) => ({ project: p, full: true }) },
  { key: 'trajectory', tool: 'hub_trajectory', args: (p) => ({ project: p }) },
  { key: 'agenda', tool: 'hub_agenda', args: (p) => ({ project: p }) },
  { key: 'presence', tool: 'hub_presence', args: () => ({}) },
  { key: 'laws', tool: 'hub_reflect', args: (p) => ({ project: p, promote: true }) },
];

// How many rows each part of the view shows; the counts beside them are always the whole.
export const LIMITS = { cards: 8, phoneCards: 6, graphNodes: 10, laws: 4, journal: 5, presence: 6, projects: 8 };

export async function collect(call, project) {
  const raw = {};
  for (const s of SOURCES) raw[s.key] = await call(s.tool, s.args(project));
  return raw;
}

export function loadStrings(lang = 'ru') {
  const f = path.join(HERE, 'strings', `${lang}.json`);
  return JSON.parse(fs.readFileSync(fs.existsSync(f) ? f : path.join(HERE, 'strings', 'en.json'), 'utf8'));
}

const list = (x) => (Array.isArray(x) ? x : []);
const str = (x) => (x == null ? '' : String(x));
const firstLine = (t) => str(t).split('\n')[0].trim();
const short = (t, n = 90) => { const s = firstLine(t); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const pad2 = (n) => String(n).padStart(2, '0');

// "2026-12-10 10:14" -> "10:14" the same day, "10.12" another
function clock(ts, nowMs) {
  const s = str(ts);
  const day = s.slice(0, 10), time = s.slice(11, 16);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  return day === today ? time : `${day.slice(8, 10)}.${day.slice(5, 7)}`;
}

function minutes(m, S) {
  if (!Number.isFinite(m) || m <= 0) return '—';
  const h = Math.floor(m / 60), r = Math.round(m % 60);
  if (h >= 48) return `~${Math.round(h / 24)} ${S.unit.d}`;
  if (!h) return `${r} ${S.unit.min}`;
  return r ? `${h} ${S.unit.h} ${pad2(r)} ${S.unit.min}` : `${h} ${S.unit.h}`;
}

// a task's place on the board, from what the hub holds on it: a result put up (claim or partial)
// waits for its reviewers; otherwise it is in work when someone holds it, open when nobody does
function column(t) {
  const tr = t.tried || {};
  if ((tr.claim || 0) + (tr.partial || 0) > 0) return 'review';
  return t.assignee ? 'work' : 'open';
}

const IMPORTANCE = { high: 'high', med: 'med', medium: 'med', low: 'low' };
const TONE = { open: 'slate', work: 'blue', review: 'violet', done: 'acc' };

export function project(raw, { project: slug, strings: S = loadStrings('ru'), nowMs = Date.now() } = {}) {
  const tasks = list(raw.tasks?.tasks).filter(t => t.project === slug);
  const kan = raw.kanban || {};
  const traj = raw.trajectory || {};
  const blockedOn = new Map(list(traj.blocked).map(b => [String(b.id), list(b.waitingOn).map(String)]));
  const critical = list(traj.criticalPath).map(String);
  const critSet = new Set(critical);

  const card = (t, col) => {
    const tr = t.tried || {};
    const waits = blockedOn.get(String(t.id)) || [];
    return {
      id: String(t.id),
      title: short(t.title || t.text),
      importance: IMPORTANCE[t.importance] || 'low',
      who: str(t.assignee),
      live: col === 'work' && !waits.length,
      reviews: Math.min(tr.review || 0, 3),
      showReviews: col === 'review',
      dep: waits.length ? `${S.board.waits} ${waits[0]}` : '',
      critical: critSet.has(String(t.id)),
    };
  };

  const cols = { open: [], work: [], review: [], done: [] };
  for (const t of tasks) cols[column(t)].push(t);
  const doneRows = list(kan.doneToday).filter(t => t.project === slug);
  const board = {};
  for (const k of Object.keys(cols)) {
    const rows = k === 'done' ? doneRows : cols[k];
    board[k] = {
      key: k, title: S.board[k], tone: TONE[k], count: rows.length,
      cards: rows.slice(0, LIMITS.cards).map(t => card(t, k)),
      more: Math.max(0, rows.length - LIMITS.cards),
    };
  }

  // the graph: the project's open tasks that wait on one another, laid out by the hub's own layers
  const openIds = new Set(tasks.map(t => String(t.id)));
  const edges = [];
  for (const t of tasks) for (const d of list(t.depends_on).map(String)) {
    if (openIds.has(d)) edges.push({ from: d, to: String(t.id), critical: critSet.has(d) && critSet.has(String(t.id)) });
  }
  const inGraph = new Set([...critical.filter(id => openIds.has(id)), ...edges.flatMap(e => [e.from, e.to])]);
  const layerOf = new Map();
  list(traj.layers).forEach((layer, i) => list(layer).forEach(id => layerOf.set(String(id), i)));
  const byId = new Map(tasks.map(t => [String(t.id), t]));
  const rows = new Map();
  const nodes = [...inGraph].slice(0, LIMITS.graphNodes).map(id => {
    const layer = layerOf.get(id) ?? 0;
    const row = rows.get(layer) || 0; rows.set(layer, row + 1);
    const t = byId.get(id) || {};
    return { id, label: short(t.text, 24), state: column(t), critical: critSet.has(id), layer, row };
  });
  const shown = new Set(nodes.map(n => n.id));
  const counts = traj.counts || {};
  const graph = {
    nodes, edges: edges.filter(e => shown.has(e.from) && shown.has(e.to)),
    critical: `${S.graph.critical} · ${minutes(counts.criticalMinutes, S)}`,
    progress: `${counts.ready ?? 0} ${S.graph.ready} · ${counts.blocked ?? 0} ${S.graph.blocked} · ${counts.open ?? tasks.length} ${S.graph.open}`,
    chain: critical.filter(id => openIds.has(id)).slice(0, 5),
    empty: !nodes.length,
  };

  // presence: the agents whose current task is one of this project's
  const projIds = new Set([...tasks.map(t => String(t.id)), ...doneRows.map(t => String(t.id))]);
  const agents = list(raw.presence?.agents).filter(a => a.task_id != null && projIds.has(String(a.task_id)));
  const presence = agents.slice(0, LIMITS.presence).map(a => {
    const live = a.live !== false;
    const state = !live ? 'gone' : a.state === 'waiting' ? 'waiting' : 'live';
    const note = state === 'gone' ? `${S.presence.gone} ${clock(a.last_seen, nowMs)}`
      : state === 'waiting' ? `${S.presence.waiting} ${a.task_id}` : S.presence.live;
    return { name: str(a.agent), kind: /agent|claude|bot/i.test(str(a.role)) ? 'agent' : 'role', state, note };
  });

  // the journal of the project, newest first, each line with its kind's word and tone
  const KIND = { decision: ['decision', 'blue'], note: ['note', 'slate'], retro: ['lesson', 'violet'], reflect: ['lesson', 'violet'],
    done: ['done', 'acc'], verdict: ['done', 'acc'], attempt: ['attempt', 'amber'], task: ['task', 'neutral'] };
  const recent = list(kan.inbox).filter(e => e.project === slug);
  const journal = recent.slice(0, LIMITS.journal).map(e => {
    const [k, tone] = KIND[e.kind] || ['note', 'slate'];
    const dead = e.kind === 'attempt' && / dead\b/.test(str(e.text));
    return { kind: dead ? S.kind.dead : S.kind[k], tone: dead ? 'red' : tone, text: short(e.text, 120), time: clock(e.ts, nowMs) };
  });

  const lawsAll = list(raw.laws?.laws);
  const laws = lawsAll.slice(-LIMITS.laws).map((l, i) => ({ n: `§${lawsAll.length - Math.min(LIMITS.laws, lawsAll.length) + i + 1}`, text: short(l.rule, 140) }));

  // the morning report: what the hub counts, for this project
  const deadToday = tasks.reduce((n, t) => n + ((t.tried?.dead || 0) && t.tried?.last && (nowMs - Date.parse(t.tried.last.replace(' ', 'T') + 'Z')) < 86400000 ? t.tried.dead : 0), 0);
  const buttons = list(raw.agenda?.ownerButtons).length;
  const report = [
    { label: S.report.closed, value: String(doneRows.length), tone: 'acc' },
    { label: S.report.dead, value: String(deadToday), tone: deadToday ? 'red' : 'slate' },
    { label: S.report.critical, value: minutes(counts.criticalMinutes, S), tone: 'acc' },
    { label: S.report.waiting, value: String(buttons), tone: buttons ? 'red' : 'slate' },
  ];

  const projects = list(raw.status?.projects)
    .map(p => ({ slug: str(p.slug || p.project || p.name), open: p.openTasks ?? p.open ?? 0 }))
    .filter(p => p.slug)
    .sort((a, b) => (a.slug === slug ? -1 : b.slug === slug ? 1 : b.open - a.open))
    .slice(0, LIMITS.projects)
    .map(p => ({ ...p, open: String(p.open), current: p.slug === slug }));

  return {
    t: S,
    project: { slug, title: slug, current: true },
    projects,
    report, whatsnew: { count: String(recent.length), label: `${S.whatsnew} · ${recent.length}` },
    morning: { label: `${S.report.title} · ${clock(new Date(nowMs).toISOString().replace('T', ' '), nowMs)}` },
    presence, presenceEmpty: !presence.length,
    board, graph, laws, lawsCount: String(lawsAll.length), journal, journalCount: String(recent.length),
    phone: { cards: [...board.work.cards, ...board.review.cards].slice(0, LIMITS.phoneCards) },
    generated: new Date(nowMs).toISOString().slice(0, 16).replace('T', ' '),
  };
}

// ── the demo: a fixture made by the hub's own server over an invented hub ─────────────────────
export function mcpCaller(hubDir, { entry = path.join(HERE, '..', 'hub', 'index.mjs'), env = {} } = {}) {
  return (calls) => {
    const reqs = [{ id: 1, method: 'initialize', params: {} }, ...calls.map((c, i) => ({ id: 10 + i, method: 'tools/call', params: c }))]
      .map(r => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n';
    const e = { ...process.env, HUBD_DIR: hubDir, HUBD_AGENT: 'hub-view', ...env };
    for (const k of ['HUBD_TOOLS', 'HUBD_PRESET', 'HUBD_MAX_OUTPUT_CHARS', 'HUBD_TEAM_DIR']) if (!(k in env)) delete e[k];
    // a whole answer, however long: a cut one is not JSON (the default buffer is 1 MB)
    const r = spawnSync(process.execPath, [entry], { input: reqs, encoding: 'utf8', env: e, timeout: 60000, maxBuffer: 256 * 1024 * 1024 });
    const res = Object.fromEntries(String(r.stdout).trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).map(m => [m.id, m]));
    return calls.map((c, i) => { const t = res[10 + i]?.result?.content?.[0]?.text; try { return JSON.parse(t); } catch { return null; } });
  };
}

// all sources in one server run: one process, the answers in SOURCES order
export function collectVia(batch, project) {
  const answers = batch(SOURCES.map(s => ({ name: s.tool, arguments: s.args(project) })));
  return Object.fromEntries(SOURCES.map((s, i) => [s.key, answers[i]]));
}

export async function demoData({ nowMs = Math.floor(Date.now() / 60000) * 60000, project: slug = 'atlas', lang = 'ru' } = {}) {
  const { writeDemo } = await import(path.join(HERE, '..', 'hub', 'lib', 'demo.mjs'));
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hubd-view-')), 'demo');
  writeDemo(dir, { nowMs });
  try {
    const raw = collectVia(mcpCaller(dir), slug);
    return { dir, raw, data: project(raw, { project: slug, strings: loadStrings(lang), nowMs }) };
  } finally { fs.rmSync(path.dirname(dir), { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--demo')) {
  const lang = process.argv.includes('--en') ? 'en' : 'ru';
  const { data } = await demoData({ lang });
  // ASCII on disk: the strings are escaped, as in strings/*.json
  process.stdout.write(JSON.stringify(data, null, 1).replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n');
}
