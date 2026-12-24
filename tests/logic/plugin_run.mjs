// plugin_run.mjs — plugin/hub.lua run by a real Lua on stand-in hub_* natives: the view is built
// for an empty project, for tasks without links and for tasks with links, and the two read actions
// answer. A Lua error is red. Text checks (plugin.mjs) cannot see one: a helper called before its
// definition once left the app on its built-in view without a word.
// Needs a Lua 5.3+ (lua5.4, lua5.3, lua or texlua; or LUA=/path). Without one the suite is red,
// not skipped. HUB_PLUGIN_DIR points the test at another copy of the package.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ok, REPO, done } from './_h.mjs';

const dir = process.env.HUB_PLUGIN_DIR || path.join(REPO, 'plugin');
const lua = [process.env.LUA, 'lua5.4', 'lua5.3', 'lua', 'texlua'].filter(Boolean)
  .find((name) => spawnSync(name, ['-v']).status === 0);
ok(!!lua, lua ? 'a Lua 5.3+ interpreter is there'
  : 'missing: Lua 5.4, needed to run plugin/hub.lua (apt install lua5.4 or brew install lua; or set LUA=/path)');

// The vocabulary of the package, as the host hands it over.
const roles = {};
for (const m of fs.readFileSync(path.join(dir, 'widgets.md'), 'utf8').matchAll(/^- `(\w+)` — (\w+)/gm)) {
  (roles[m[2]] ||= []).push(m[1]);
}

const lit = (v) => {
  if (v === null || v === undefined) return 'nil';
  if (Array.isArray(v)) return `{${v.map(lit).join(',')}}`;
  if (typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `[${JSON.stringify(k)}]=${lit(x)}`).join(',')}}`;
  return JSON.stringify(v);
};

const card = (id, extra) => ({ id, title: `task ${id}`, closed: false, status: 'open', ...extra });
const filled = (cards) => ({
  cards,
  events: cards.map((c) => ({ ev: 'add', id: c.id, agent: 'dev', t: { id: c.id, text: c.title } })),
  tail: [{ kind: 'note', text: 'a line', agent: 'dev', ts: 1798000000 }, { kind: 'attempt', text: 'tried' }],
  presence: [{ agent: 'dev', state: 'working', fresh: true, task_id: cards[0].id }],
  laws: ['one law'],
});
const CASES = {
  empty: { cards: [], events: [], tail: [], presence: [], laws: [] },
  unlinked: filled([card('a-1'), card('a-2', { closed: true, status: 'done' })]),
  linked: filled([card('a-1'), card('a-2', { depends_on: ['a-1'], status: 'in_progress' }), card('a-3', { closed: true })]),
};

const run = (name, c) => {
  const script = `
local CASE = ${lit({ ...c, roles })}
local function all() return CASE.cards end
function hub_widgets_vocab()
  local names = {}
  for _, list in pairs(CASE.roles) do for _, n in ipairs(list) do names[#names + 1] = n end end
  return { names = names, by_role = CASE.roles }
end
function hub_rooms() return { { id = "!hub-demo:hubd", name = "demo" } } end
function hub_room_events() return CASE.events end
function hub_tasks() return CASE.events end
function hub_journal_tail() return CASE.tail end
function hub_presence() return CASE.presence end
function hub_laws() return CASE.laws end
function hub_task_cards()
  local open = 0
  for _, c in ipairs(all()) do if not c.closed then open = open + 1 end end
  return { total = #all(), open = open, items = all() }
end
function hub_task_card(id) for _, c in ipairs(all()) do if c.id == id then return c end end end
dofile(${JSON.stringify(path.join(dir, 'hub.lua'))})
local view = hub_widget_view("!hub-demo:hubd")
for _, w in ipairs(view.widgets) do
  local d = w.data or {}
  local column = d.columns and next(d.columns) or ""
  local work = 0
  for _, card in ipairs(d.columns and d.columns[column] or {}) do if card.column == "work" then work = work + 1 end end
  print("widget", w.role, w.type, column, d.edges and #d.edges or 0, d.items and #d.items or 0, work, tostring(d.collapsed))
end
print("actions", #view.actions)
print("list", #hub_call("task_list", { project = "demo" }).items)
if CASE.cards[1] then print("get", tostring(hub_call("task_get", { id = CASE.cards[1].id }).complete)) end
`;
  const file = path.join(os.tmpdir(), `hub-plugin-${process.pid}-${name}.lua`);
  fs.writeFileSync(file, script);
  const r = spawnSync(lua, [file], { encoding: 'utf8', timeout: 60000 });
  fs.rmSync(file, { force: true });
  ok(r.status === 0, `${name}: the view and the read actions run${r.status === 0 ? '' : ': ' + ((r.stderr || '') + (r.stdout || '')).split('\n').find((l) => /error|attempt/i.test(l))}`);
  const lines = (r.stdout || '').trim().split('\n').map((l) => l.split('\t'));
  return {
    widgets: lines.filter((l) => l[0] === 'widget').map(([, role, type, column, edges, items, work, collapsed]) =>
      ({ role, type, column, edges: +edges, items: +items, work: +work, collapsed })),
    value: (key) => lines.find((l) => l[0] === key)?.[1],
  };
};

if (lua) {
  const empty = run('empty', CASES.empty);
  ok(empty.widgets.length === 0 && +empty.value('actions') > 0, 'an empty project has actions and no parts');

  const unlinked = run('unlinked', CASES.unlinked);
  ok(unlinked.widgets.some((w) => w.role === 'kanban') && !unlinked.widgets.some((w) => w.role === 'graph'),
    'tasks without links: columns and no graph');
  ok(unlinked.widgets.some((w) => w.column === 'closed' && w.collapsed === 'false'), 'the done column is shown');
  ok(unlinked.value('list') === '2' && unlinked.value('get') === 'true', 'the list and one task answer');

  const linked = run('linked', CASES.linked);
  const graph = linked.widgets.find((w) => w.role === 'graph');
  ok(graph?.type === 'GraphView' && graph.edges === 1 && graph.items >= 2, 'tasks with links: a graph with its edge and tasks');
  ok(linked.widgets.some((w) => w.column === 'open' && w.work >= 1), 'a task in progress is named for the work column');
}

done();
