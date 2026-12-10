// plugin.mjs — the hub view plugin (plugin/): its description parses as an rfw text library, asks
// the client only for widgets it names in widgets.json (or the core set), reads only data the
// projection makes; the projection reads the hub through its MCP tools and writes nothing to it;
// the fixture has the projection's shape; the strings are one set of keys in every language.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ok, mktmp, REPO, done } from './_h.mjs';

const P = path.join(REPO, 'plugin');
const view = await import(path.join(P, 'project.mjs'));
const { writeDemo } = await import(path.join(REPO, 'hub/lib/demo.mjs'));
const manifest = JSON.parse(fs.readFileSync(path.join(P, 'manifest.json'), 'utf8'));
const vocab = JSON.parse(fs.readFileSync(path.join(P, 'widgets.json'), 'utf8'));
const src = fs.readFileSync(path.join(P, manifest.view.library), 'utf8');

// ── a parser for the rfw text format, as much of it as a library uses ──────────────────────────
function tokenize(s) {
  const out = []; let i = 0, line = 1;
  const push = (t, v) => out.push({ t, v, line });
  while (i < s.length) {
    const c = s[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (s.startsWith('//', i)) { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (s.startsWith('/*', i)) { const e = s.indexOf('*/', i + 2); if (e < 0) throw new Error(`line ${line}: comment not closed`); line += s.slice(i, e).split('\n').length - 1; i = e + 2; continue; }
    if (s.startsWith('...', i)) { push('...', '...'); i += 3; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1, v = '';
      while (j < s.length && s[j] !== c) { if (s[j] === '\\') { v += s[j + 1]; j += 2; } else v += s[j++]; }
      if (j >= s.length) throw new Error(`line ${line}: string not closed`);
      push('str', v); i = j + 1; continue;
    }
    const num = /^-?(0x[0-9a-fA-F]+|\d+(\.\d+)?([eE][-+]?\d+)?)/.exec(s.slice(i));
    if (num && (c === '-' || /\d/.test(c))) { push(num[2] || num[3] ? 'double' : 'int', num[0]); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
    if (id) { push('id', id[0]); i += id[0].length; continue; }
    if ('{}()[]:,;=.'.includes(c)) { push(c, c); i++; continue; }
    throw new Error(`line ${line}: unexpected ${JSON.stringify(c)}`);
  }
  return out;
}

function parseLibrary(s) {
  const tk = tokenize(s); let k = 0;
  const peek = (o = 0) => tk[k + o] || { t: 'eof', v: '', line: -1 };
  const take = (t, v) => {
    const x = peek();
    if (x.t !== t || (v !== undefined && x.v !== v)) throw new Error(`line ${x.line}: expected ${v ?? t}, found ${x.v || x.t}`);
    k++; return x;
  };
  const lib = { imports: [], widgets: new Map(), calls: [], refs: [], events: [] };
  const comma = (close) => { if (peek().t === ',') take(','); else if (peek().t !== close) take(close); };
  function ref(scope) {
    const parts = [take('id').v];
    while (peek().t === '.') { take('.'); const x = peek(); if (x.t !== 'id' && x.t !== 'int') throw new Error(`line ${x.line}: bad reference`); parts.push(take(x.t).v); }
    const r = { parts, scope: { ...scope }, line: tk[k - 1].line };
    lib.refs.push(r); return r;
  }
  function value(scope) {
    const x = peek();
    if (x.t === 'str' || x.t === 'int' || x.t === 'double') { k++; return x.v; }
    if (x.t === '{') return map(scope);
    if (x.t === '[') return list(scope);
    if (x.t === 'id') {
      if (['true', 'false', 'null'].includes(x.v)) { k++; return x.v; }
      if (x.v === 'switch') { k++; value(scope); take('{'); while (peek().t !== '}') { if (peek().v === 'default') take('id'); else value(scope); take(':'); value(scope); comma('}'); } take('}'); return 'switch'; }
      if (x.v === 'event') { k++; const name = take('str').v; lib.events.push(name); map(scope); return 'event'; }
      if (x.v === 'set') { k++; const r = ref(scope); if (r.parts[0] !== 'state') throw new Error(`line ${x.line}: set must name state`); take('='); value(scope); return 'set'; }
      if (peek(1).t === '(') {
        k += 2; const call = { name: x.v, args: [], line: x.line }; lib.calls.push(call);
        while (peek().t !== ')') { call.args.push(take('id').v); take(':'); value(scope); comma(')'); }
        take(')'); return call;
      }
      return ref(scope);
    }
    throw new Error(`line ${x.line}: unexpected ${x.v || x.t}`);
  }
  function map(scope) {
    take('{'); const keys = [];
    while (peek().t !== '}') { const key = peek().t === 'str' ? take('str').v : take('id').v; keys.push(key); take(':'); value(scope); comma('}'); }
    take('}'); return keys;
  }
  function list(scope) {
    take('[');
    while (peek().t !== ']') {
      if (peek().t === '...') {
        take('...'); take('id', 'for'); const v = take('id').v; take('id', 'in'); const over = ref(scope); take(':');
        value({ ...scope, [v]: over.parts });
      } else value(scope);
      comma(']');
    }
    take(']'); return 'list';
  }
  while (peek().t === 'id' && peek().v === 'import') { k++; const n = [take('id').v]; while (peek().t === '.') { take('.'); n.push(take('id').v); } take(';'); lib.imports.push(n.join('.')); }
  while (peek().t !== 'eof') {
    take('id', 'widget'); const name = take('id').v;
    if (lib.widgets.has(name)) throw new Error(`widget ${name} declared twice`);
    const state = peek().t === '{' ? map({}) : [];
    take('='); const root = value({}); take(';');
    lib.widgets.set(name, { state, root });
  }
  return lib;
}

let lib = null, err = null;
try { lib = parseLibrary(src); } catch (e) { err = e.message; }
ok(lib && !err, `plugin: ${manifest.view.library} parses as an rfw text library${err ? ' — ' + err : ''}`);

// a parse that accepts anything proves nothing: these must fail
for (const [bad, what] of [['widget A = B(x: );', 'a missing value'], ['widget A = B(x: 1.0;', 'an open call'], ['import core.widgets\nwidget A = B();', 'an import without ;'], ['widget A = B(x: "a);', 'an open string']]) {
  let threw = false; try { parseLibrary(bad); } catch { threw = true; }
  ok(threw, `plugin: the parser refuses ${what}`);
}

// ── the widgets it asks for are the core set, its own, or named in widgets.json ─────────────────
const local = new Set(lib.widgets.keys());
const core = new Set(vocab.core);
const named = vocab.widgets;
const unknown = [...new Set(lib.calls.map(c => c.name))].filter(n => !local.has(n) && !core.has(n) && !named[n]);
ok(!unknown.length, `plugin: every widget is core, the library's own or in widgets.json${unknown.length ? ' — not: ' + unknown.join(', ') : ''}`);
const badArgs = lib.calls.filter(c => named[c.name]).flatMap(c => c.args.filter(a => !(a in named[c.name].args)).map(a => `${c.name}.${a} (line ${c.line})`));
ok(!badArgs.length, `plugin: every argument given to a set widget is one widgets.json lists${badArgs.length ? ' — not: ' + badArgs.join(', ') : ''}`);
const unused = Object.keys(named).filter(n => !lib.calls.some(c => c.name === n));
ok(!unused.length, `plugin: widgets.json asks for nothing the view does not use${unused.length ? ' — unused: ' + unused.join(', ') : ''}`);
ok(lib.imports.includes('core.widgets') && lib.imports.includes(vocab.library) && manifest.view.widgetSet.library === vocab.library,
  `plugin: the library imports core.widgets and ${vocab.library}, the set the manifest names`);
const entries = Object.values(manifest.view.entries);
ok(entries.every(e => local.has(e)), `plugin: the manifest's entries are widgets of the library (${entries.join(', ')})`);
ok([...new Set(lib.events)].sort().join() === [...manifest.view.events].sort().join(), `plugin: the manifest lists exactly the events the view sends (${[...new Set(lib.events)].join(', ')})`);
ok(manifest.data.tools.join() === view.SOURCES.map(s => s.tool).join(), 'plugin: the manifest lists exactly the tools the projection reads');

// ── the projection, through the hub's own MCP server, over an invented hub ──────────────────────
const NOW = Math.floor(Date.now() / 60000) * 60000;
const D = path.join(mktmp(), 'demo');
writeDemo(D, { nowMs: NOW });
const call = view.mcpCaller(D);
// one result put up for review, so the review column has a card: the hub's own attempt tool
const put = call([{ name: 'hub_attempt', arguments: { task: 'fir-4', by: 'atlas-dev', outcome: 'claim', lens: 'copy', tried: 'rewrote the hero and the Team screen', result: 'both screens redone, screenshots attached' } }]);
ok(put[0] && put[0].ok, `plugin: a claim is put up on a demo task through hub_attempt (${JSON.stringify(put[0]).slice(0, 120)})`);

const state = () => {
  const h = crypto.createHash('sha1');
  const walk = (d) => { for (const f of fs.readdirSync(d).sort()) { const p = path.join(d, f); const st = fs.statSync(p);
    if (st.isDirectory()) { if (!['.qstate', '.git', '.cache'].includes(f)) walk(p); }
    else if (/^(tasks|journal|attempts|events)|\.md$/.test(f) && !/^presence/.test(f)) h.update(path.relative(D, p) + ':' + fs.readFileSync(p)); } };
  walk(D); return h.digest('hex');
};
const before = state();
const raw = view.collectVia(call, 'atlas');
ok(before === state(), 'plugin: the projection writes nothing to the hub (tasks, journal, attempts, cards unchanged)');
ok(view.SOURCES.every(s => raw[s.key] && typeof raw[s.key] === 'object'), `plugin: every tool answers as JSON (${view.SOURCES.map(s => s.tool).join(', ')})`);

const en = view.loadStrings('en');
const data = view.project(raw, { project: 'atlas', strings: en, nowMs: NOW });
const b = data.board;
ok(b.work.count >= 1 && b.open.count >= 1 && b.done.count >= 1, `plugin: the board has open, in-work and done cards (${b.open.count}/${b.work.count}/${b.review.count}/${b.done.count})`);
ok(b.review.cards.some(c => c.id === 'fir-4' && c.showReviews) && !b.work.cards.some(c => c.id === 'fir-4'),
  'plugin: a task with a result put up is in review, with its reviewer marks, and not in work');
ok(data.graph.nodes.some(n => n.critical) && data.graph.edges.some(e => e.critical) && data.graph.chain.length >= 2,
  `plugin: the graph has the critical path from hub_trajectory (${data.graph.chain.join(' -> ')})`);
const fir2 = b.work.cards.find(c => c.id === 'fir-2');
ok(fir2 && /fir-1/.test(fir2.dep) && !fir2.live, 'plugin: a task waiting on another says on which, and is not shown live');
ok(data.laws.length >= 1 && data.laws[0].n.startsWith('§'), `plugin: the laws come from hub_reflect (${data.laws.length})`);
ok(data.journal.length >= 3 && data.journal.every(j => j.kind && j.tone && j.time), `plugin: journal rows carry their kind, tone and time (${data.journal.length})`);
ok(data.report.length === 4 && data.report.every(r => typeof r.value === 'string'), 'plugin: the morning report has its four rows');
ok(data.projects[0].slug === 'atlas' && data.projects[0].current && data.projects.length >= 2, `plugin: the rail lists the hub's projects, this one first (${data.projects.map(p => p.slug).join(', ')})`);
ok(data.t === en && data.morning.label.startsWith(en.report.title), 'plugin: the labels are the strings of the language asked for');

// ── every data reference of the view resolves in what the projection makes ────────────────────
const resolve = (obj, parts) => {
  let v = obj;
  for (const p of parts) { if (v == null) return undefined; v = Array.isArray(v) && /^\d+$/.test(p) ? v[+p] : v[p]; }
  return v;
};
const elementOf = (root, parts) => { const l = resolve(root, parts.slice(1)); return Array.isArray(l) ? l[0] : undefined; };
const missing = [];
for (const r of lib.refs) {
  const head = r.parts[0];
  if (head === 'args' || head === 'state') continue;
  if (head === 'data') { if (resolve(data, r.parts.slice(1)) === undefined) missing.push(`${r.parts.join('.')} (line ${r.line})`); continue; }
  const over = r.scope[head];
  if (!over) { missing.push(`${r.parts.join('.')} (line ${r.line}): no such name in scope`); continue; }
  if (over[0] !== 'data') continue;                       // a loop over an argument: checked where the argument is given
  const el = elementOf(data, over);
  if (el !== undefined && r.parts.length > 1 && resolve(el, r.parts.slice(1)) === undefined) missing.push(`${r.parts.join('.')} (line ${r.line})`);
}
ok(!missing.length, `plugin: every data reference of the view is in the projection${missing.length ? ' — not: ' + missing.join(', ') : ''}`);
// and the argument loops: a board column's cards carry what TaskCardView reads
const cardKeys = ['id', 'title', 'importance', 'who', 'live', 'critical', 'reviews', 'showReviews', 'dep'];
ok(Object.values(b).every(col => ['title', 'count', 'tone', 'more', 'cards'].every(x => x in col) && col.cards.every(c => cardKeys.every(x => x in c))),
  'plugin: every board column and card has the fields BoardColumn and TaskCardView read');

// ── the fixture is what the projection makes; the strings are one set of keys ──────────────────
const shape = (v) => Array.isArray(v) ? (v.length ? [shape(v[0])] : []) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, shape(v[k])])) : typeof v;
const fixture = JSON.parse(fs.readFileSync(path.join(P, manifest.data.fixture), 'utf8'));
const keysOf = (o) => Object.keys(o).sort().join();
ok(keysOf(fixture) === keysOf(data) && JSON.stringify(shape(fixture.board.work)) === JSON.stringify(shape(data.board.work)) && JSON.stringify(shape(fixture.graph)) === JSON.stringify(shape(data.graph)),
  'plugin: the fixture has the shape the projection makes (node plugin/project.mjs --demo writes it)');
const flat = (o, pre = '') => Object.entries(o).flatMap(([k, v]) => v && typeof v === 'object' ? flat(v, pre + k + '.') : [pre + k]).sort().join();
const ru = view.loadStrings('ru');
ok(flat(ru) === flat(en) && /[\u0400-\u04FF]/.test(ru.board.open), 'plugin: ru and en strings have the same keys, the ru ones in Russian');
const files = ['hub.rfwtxt', 'project.mjs', 'manifest.json', 'widgets.json', 'strings/ru.json', 'strings/en.json', manifest.data.fixture];
const nonAscii = files.filter(f => /[\u0400-\u04FF]/.test(fs.readFileSync(path.join(P, f), 'utf8')));
ok(!nonAscii.length, `plugin: no Cyrillic on disk, the strings are escaped${nonAscii.length ? ' — in ' + nonAscii.join(', ') : ''}`);

done();
