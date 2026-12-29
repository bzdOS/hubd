// plugin_run.mjs — plugin/hub.lua run by a real Lua on stand-in hub_* natives: the view is built
// for an empty project, for tasks without links and for tasks with links, and the two read actions
// answer. A Lua error is red. Text checks (plugin.mjs) cannot see one: a helper called before its
// definition once left the app on its built-in view without a word.
// Needs a Lua 5.3+ (lua5.4, lua5.3, lua or texlua; or LUA=/path). Without one the suite is red,
// not skipped. HUB_PLUGIN_DIR points the test at another copy of the package.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ok, REPO, done, mktmp } from './_h.mjs';

const dir = process.env.HUB_PLUGIN_DIR || path.join(REPO, 'plugin');
const lua = [process.env.LUA, 'lua5.4', 'lua5.3', 'lua', 'texlua'].filter(Boolean)
  .find((name) => spawnSync(name, ['-v']).status === 0);
ok(!!lua, lua ? 'a Lua 5.3+ interpreter is there'
  : 'missing: Lua 5.4, needed to run plugin/hub.lua (apt install lua5.4 or brew install lua; or set LUA=/path)');

// The vocabulary of the package as the host hands it over. Its parser knows only these roles
// (the first one found in a line is the line's role, else "other"), so a part with any other
// role has to be found by the widget's name.
const HOST_ROLES = ['kanban', 'graph', 'thread', 'presence', 'laws', 'journal', 'attempts',
  'morning', 'whatsnew', 'agenda'];
const roles = {};
for (const line of fs.readFileSync(path.join(dir, 'widgets.md'), 'utf8').split('\n')) {
  const role = HOST_ROLES.find((k) => line.toLowerCase().includes(k)) || 'other';
  for (const [, name] of line.matchAll(/`([^`]+)`/g)) (roles[role] ||= []).push(name.trim());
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
  // the way to the trunk, as a host that keeps a task's other fields puts it on the card
  staged: (() => {
    const at = (name, state) => ({ stage: { at: name, ...(state ? { state } : {}), since: '2027-01-03 09:00' } });
    return filled([
      card('s-1', { extra: at('review'), review: [{ project: 'x', said: 'object' }] }),
      card('s-2', { extra: at('ci', 'queued') }),
      card('s-3', { extra: at('work', 'red') }),
      card('s-4', { extra: at('merged') }),
      card('s-5', { extra: at('ci', 'running'), depends_on: ['s-1'] }),
      card('s-6', { extra: { ...at('review'), waits: { by: 'lead', what: 'which one', ts: '2027-01-03 10:00' } } }),
      card('s-7', { extra: { prepared: true } }),
      card('s-8', { extra: { prepared: false } }),
      card('s-9', { extra: at('work', 'returned'), depends_on: ['s-0'] }),
      card('s-10', { extra: { stage: { at: {}, state: {}, since: {} }, waits: { by: {}, what: {}, ts: {} } } }),
    ]);
  })(),
  reviewed: (() => {
    const c = filled([card('a-1'), card('a-2', { closed: true, status: 'done' }), card('a-3', { status: 'blocked' }), card('a-4')]);
    const need = (id) => ({ ev: 'review', id, node: 'one', ts: '2026-12-20 10:00', r: { kind: 'need', need: ['x', 'y'] } });
    const rule = (id, project, verdict, ts, node = 'one') => ({ ev: 'review', id, node, ts, r: { kind: 'verdict', project, verdict } });
    c.events.push(
      need('a-1'), rule('a-1', 'x', 'agree', '2026-12-30 10:00'), rule('a-1', 'x', 'object', '2026-12-29 10:00'),
      need('a-4'), rule('a-4', 'x', 'object', '2027-01-02 10:00', 'two'), rule('a-4', 'y', 'agree', '2027-01-02 10:00', 'two'),
      { ev: 'set', id: 'a-2', node: 'two', ts: '2026-12-31 09:00', patch: { status: 'done' } },
    );
    return c;
  })(),
  // the host cut the tail: the events reach back three days and a bit
  cut: (() => {
    const c = filled([card('a-1'), card('a-2', { closed: true, status: 'done' })]);
    c.events.splice(0, c.events.length,
      { ev: 'set', id: 'b-1', node: 'one', ts: '2026-12-31 08:00', patch: { status: 'done' } },
      { ev: 'set', id: 'b-3', node: 'one', ts: '2027-01-01 12:00', patch: { status: 'done' } },
      { ev: 'set', id: 'b-2', node: 'one', ts: '2027-01-03 09:00', patch: { status: 'done' } });
    return c;
  })(),
  hours: (() => {
    const c = filled([card('a-1')]);
    c.events.splice(0, c.events.length, { ev: 'set', id: 'b-1', node: 'one', ts: '2027-01-03 09:00', patch: { status: 'done' } });
    return c;
  })(),
  linked: filled([card('a-1'), card('a-2', { depends_on: ['a-1'], status: 'in_progress' }), card('a-3', { closed: true })]),
  // the record of the day, written by `hub records --publish` into the general project
  records: (() => {
    const c = filled([card('a-1')]);
    const told = (day, ts, text) => ({ kind: 'records', agent: 'records@hub', project: 'general', day, ts, text });
    const newest = told('2027-01-02', '2027-01-03 01:00', 'Record of 2027-01-02: agents 5');
    c.tail.push(newest);
    c.general = [told('2027-01-01', '2027-01-02 23:00', 'Record of 2027-01-01: agents 4'), newest,
      { ...told('2027-01-02', '2027-01-03 02:00', 'Record of 2027-01-02: decisions 7'),
        records: [{ id: 'decisions', value: 7, previous: 6, previousDay: '2027-01-01' }] }];
    newest.records = [{ id: 'a_measure_of_a_later_hubd', value: 5, previous: 4, previousDay: '2027-01-01' }];
    return c;
  })(),
  stale: (() => {
    const c = filled([card('a-1')]);
    c.general = [{ kind: 'records', project: 'general', day: '2027-01-01', ts: '2027-01-02 09:00', text: 'Record of 2027-01-01: agents 4' }];
    return c;
  })(),
  // linked tasks of the room's own project stand on its map
  mapped: filled([card('a-1', { project: 'demo' }), card('a-2', { project: 'demo', status: 'in_progress', depends_on: ['a-1'] })]),
};

const stand = fs.readFileSync(path.join(REPO, 'hub/lib/plugin_stand.lua'), 'utf8');

const run = (name, c) => {
  const script = `
local __hub_case = ${lit({ ...c, roles })}
local __hub_names = {}
${stand}
dofile(${JSON.stringify(path.join(dir, 'hub.lua'))})
local view = hub_widget_view("!hub-demo:hubd")
for _, w in ipairs(view.widgets) do
  local d = w.data or {}
  local column = d.columns and next(d.columns) or ""
  local work = 0
  for _, card in ipairs(d.columns and d.columns[column] or {}) do if card.column == "work" then work = work + 1 end end
  local first = d.columns and d.columns[column] and d.columns[column][1]
  for _, c in ipairs(d.columns and d.columns.open or {}) do
    if c.checks then print("checks-" .. c.id, c.column or "-", table.concat(c.checks, ",")) end
    for _, m in ipairs(c.marks or {}) do print("mark-" .. c.id, c.column or "-", m.text.en, m.tone or "-") end
    print("column-" .. c.id, c.column or "-")
  end
  if d.board then
    local ids = {}
    for _, b in ipairs(d.board.columns) do ids[#ids + 1] = b.id end
    print("board", table.concat(ids, ","))
  end
  if w.role == "tempo" then print("tempo", d.closed .. "/" .. d.total .. " " .. d.per_day .. " " .. d.span .. " " .. table.concat(d.days, ",") .. " " .. d.blocked) end
  if w.role == "machines" then print("machines", d.n) end
  if w.role == "resources" then
    print("resources", d.all .. " " .. #d.items .. " " .. #d.edges .. " " .. tostring(d.center) .. " " .. tostring(d.partial))
  end
  print("widget", w.role, w.type, column, d.edges and #d.edges or 0, d.items and #d.items or 0, work, tostring(d.collapsed))
end
local function map_of(shown)
  for _, w in ipairs(shown.widgets) do
    if w.tab == "map" then return w end
  end
end
local function said(map)
  local types, ids, scene, buttons = {}, {}, nil, {}
  for _, c in ipairs(map.data.children) do
    types[#types + 1] = c.type
    if c.type == "Scene" then scene = c.data end
    for _, one in ipairs(c.data.children or {}) do
      if one.type == "Button" then buttons[#buttons + 1] = one.data.text.en .. ":" .. tostring(one.on.onTap.args.flat) end
      if one.type == "ListRow" then ids[#ids + 1] = one.on.onTap.action .. ":" .. one.on.onTap.args.id end
    end
  end
  return map.type, table.concat(types, ","), tostring(scene.camera.flat), table.concat(buttons, ","), #scene.points, table.concat(ids, ",")
end
local map = map_of(view)
if map then
  print("map", said(map))
  local choice
  for _, a in ipairs(view.actions) do
    if a.id == "map_view" then choice = tostring(a.writes) .. " " .. tostring(a.keeps) end
  end
  print("choice", choice)
  hub_call("map_view", { flat = true })
  print("flat", said(map_of(hub_widget_view("!hub-demo:hubd"))))
  hub_call("map_view", { flat = false })
  print("volume", said(map_of(hub_widget_view("!hub-demo:hubd"))))
  print("unsaid", tostring(pcall(hub_call, "map_view", {})))
end
for _, w in ipairs(view.widgets) do
  if w.role == "morning" or w.role == "whatsnew" or w.role == "journal" then
    for _, row in ipairs(w.data.rows or w.data.entries) do
      print("row-" .. w.role, row.kind, row.text)
      if row.textWord then print("worded-" .. w.role, row.textWord.en, row.textWord.ru) end
    end
  end
end
for _, row in ipairs(hub_call("whatsnew", {}).journal) do print("row-action", row.kind, row.text) end
print("actions", #view.actions)
for _, w in ipairs(view.widgets) do
  if w.role == "kanban" then print("opens", w.on and w.on.onOpen and w.on.onOpen.action or "-") end
end
for _, a in ipairs(view.actions) do
  if a.id == "task_get" then print("reading", tostring(a.writes), tostring(a.on)) end
end
for i, ask in ipairs(CASE.asks or {}) do
  local a = hub_call("resources", ask)
  local names = {}
  for _, item in ipairs(a.items) do names[#names + 1] = item.slug end
  print("ask" .. i, a.all .. " " .. a.total .. " " .. tostring(a.partial) .. " " .. tostring(a.center) .. " " .. table.concat(names, ",") .. " " .. #a.edges)
end
print("list", #hub_call("task_list", { project = "demo" }).items)
if CASE.cards[1] then
  local one = hub_call("task_get", { id = CASE.cards[1].id })
  print("get", tostring(one.complete))
  local told = {}
  for _, h in ipairs(one.history or {}) do told[#told + 1] = h.ev .. (h.status and ":" .. h.status or "") end
  print("history", table.concat(told, ","))
end
`;
  const file = path.join(mktmp(), `${name}.lua`);
  fs.writeFileSync(file, script);
  const r = spawnSync(lua, [file], { encoding: 'utf8', timeout: 60000 });
  ok(r.status === 0, `${name}: the view and the read actions run${r.status === 0 ? '' : ': ' + ((r.stderr || '') + (r.stdout || '')).split('\n').find((l) => /error|attempt to/i.test(l))}`);
  const lines = (r.stdout || '').trim().split('\n').map((l) => l.split('\t'));
  return {
    widgets: lines.filter((l) => l[0] === 'widget').map(([, role, type, column, edges, items, work, collapsed]) =>
      ({ role, type, column, edges: +edges, items: +items, work: +work, collapsed })),
    value: (key) => lines.find((l) => l[0] === key)?.[1],
    line: (key) => lines.find((l) => l[0] === key)?.slice(1).join(' '),
    lines: (key) => lines.filter((l) => l[0] === key).map((l) => l.slice(1).join(' | ')),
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
  ok(unlinked.lines('opens').join() === 'task_get,task_get', `every column of cards opens a task by the action it names (${unlinked.lines('opens')})`);
  ok(unlinked.line('reading') === 'false nil', 'and that action is declared as reading, with no button');
  ok(unlinked.value('history') === 'add', 'one task tells what happened to it');

  // the map tab is laid out by the plugin: the canvas, the choice of the view, the legend, the list
  const mapped = run('mapped', CASES.mapped);
  const rows = 'task_get:a-1,task_get:a-2';
  ok(mapped.line('map') === `Column Scene,Row,Row,Column nil Flat:true 2 ${rows}`, `the map is a column of the canvas, a button, the legend and a row per point (${mapped.line('map')})`);
  ok(mapped.line('choice') === 'false true', 'the choice of the view is kept by the device, no record of the hub');
  ok(mapped.line('flat') === `Column Scene,Row,Row,Column true Volume:false 2 ${rows}`, `flat once chosen stays flat (${mapped.line('flat')})`);
  ok(mapped.line('volume') === `Column Scene,Row,Row,Column false Flat:true 2 ${rows}`, `and volume once chosen stays volume (${mapped.line('volume')})`);
  ok(mapped.value('unsaid') === 'false', 'a choice that says neither is refused');
  ok(unlinked.line('map') === 'Column Scene,Row,Row nil Flat:true 0 ', `a map with no point has no empty list (${unlinked.line('map')})`);
  ok(empty.line('map') === undefined, 'an empty project has no map');

  const reviewed = run('reviewed', CASES.reviewed);
  ok(reviewed.line('checks-a-1') === 'work agree,pending', 'external review is no column of its own: the later verdict stands, a project not heard is marked');
  ok(reviewed.lines('mark-a-1').join() === 'work | External review: waits y | warn', 'and the card says whom it waits for');
  ok(reviewed.line('checks-a-4') === '- object,agree', 'every project ruled: the objection stays marked');

  const staged = run('staged', CASES.staged);
  const columns = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => staged.value(`column-s-${i}`)).join();
  ok(columns === 'review,ci,work,merged,dep,owner,-,-,work', `the stage takes the column, a stop takes it over (${columns})`);
  const marks = (id) => staged.lines(`mark-${id}`).map((l) => l.split(' | ')[1]).join(';');
  ok(marks('s-1') === 'for 1 h;External review: against x', `an external review objection is a mark beside the wait (${marks('s-1')})`);
  ok(marks('s-2') === 'queued;for 1 h' && marks('s-3') === 'build red' && marks('s-9') === 'returned', 'queued, red and returned say so');
  ok(marks('s-5') === 'running;waits for #s-1;for 1 h', `a task waiting on an open one keeps its stage marks (${marks('s-5')})`);
  ok(marks('s-6') === 'lead asks: which one;for 0 min', `the stop on the owner says who asks what, and counts from the question (${marks('s-6')})`);
  ok(marks('s-8') === 'not prepared' && marks('s-7') === '', 'a task nobody prepared is told apart where the hub prepares tasks');
  ok(staged.value('column-s-10') === '-' && marks('s-10') === '', 'fields that are not words leave the card in the first column, unmarked');
  ok(staged.value('board') === 'open,work,review,ci,merged,dep,owner,closed', 'every column with a card is described, in order');
  ok(reviewed.value('board') === 'open,work,review,ci,closed', 'an empty optional column is not listed');

  // the same tasks on an older host: the board as before, with no stage
  const noExtra = run('no-extra', { ...CASES.staged, old: true });
  const was = [1, 2, 6, 8].map((i) => noExtra.value(`column-s-${i}`)).join();
  ok(was === 'work,-,-,-', `an older host: the live task in work, the rest open (${was})`);
  ok(noExtra.lines('mark-s-2').length === 0 && noExtra.value('board') === 'open,work,review,ci,dep,closed', 'no stage marks, and the waits for tasks still read');
  ok(reviewed.value('machines') === '2', 'the machines of the last week are counted');
  ok(reviewed.widgets.some((w) => w.role === 'tempo' && w.type === 'TempoLine')
    && reviewed.widgets.some((w) => w.role === 'machines' && w.type === 'MachinesPlate'), 'tempo and machines are drawn by their widgets');

  const cut = run('cut', CASES.cut);
  ok(cut.line('tempo') === '1/2 0.7 3 0,1,1 0', 'a cut tail is divided by the three days it reaches, closed of all from the counts');
  ok(cut.value('machines') === '1', 'one machine');
  const hours = run('hours', CASES.hours);
  ok(hours.value('tempo') === undefined, 'under a day of events there is no tempo');

  // a host that knows no options: it hands over its first cards, the plugin pages and walks them
  const cards = [['a', 'host'], ['b', 'service'], ['c', 'service'], ['d', 'role'], ['e', 'role']]
    .map(([slug, type]) => ({ slug, type }));
  const links = [['b', 'a'], ['c', 'a'], ['d', 'b'], ['e', 'd']].map(([from, to]) => ({ from, rel: 'runs_on', to }));
  const older = run('older', { ...CASES.unlinked, resources: { total: 221, items: cards, edges: links }, asks: [
    { query: 'SERV' }, { type: 'role', offset: 1 }, { around: 'b', depth: 1 }, { around: 'a', depth: 2 }, { offset: 3, limit: 2 }, { around: 'gone' },
  ] });
  ok(older.value('resources') === '221 3 2 a true' && older.widgets.some((w) => w.role === 'resources' && w.type === 'ResourceMap'),
    'an older host: the view shows the most linked card with its neighbours, out of the cards held');
  ok(older.value('ask1') === '221 2 true nil b,c 0', 'an older host: search by name or kind');
  ok(older.value('ask2') === '221 2 true nil e 0', 'an older host: one kind, a page further');
  ok(older.value('ask3') === '221 3 true b b,a,d 2', 'an older host: a card and its neighbours');
  ok(older.value('ask4') === '221 4 true a a,b,c,d 3', 'an older host: two steps, not three');
  ok(older.value('ask5') === '221 5 true nil d,e 1', 'an older host: offset and limit');
  ok(older.value('ask6') === '221 0 true nil  0', 'an older host: a card it does not hold');
  // a host that knows them answers with kinds: its answer is passed on as it is
  const newer = run('newer', { ...CASES.unlinked, asks: [{ query: 'x' }], resources: { total: 1, center: 'z',
    items: [{ slug: 'z', type: 'host', degree: 40 }], edges: [], kinds: [{ type: 'host', count: 200 }, { type: 'role', count: 21 }] } });
  ok(newer.value('resources') === '221 1 0 z false' && newer.value('ask1') === '221 1 false z z 0',
    'a host that answers with kinds is taken at its word');
  ok(newer.value('asked') !== undefined, 'the options reach the host');
  const bare = run('bare', { ...CASES.empty, resources: { total: 0, items: [], edges: [] } });
  ok(bare.value('resources') === '0 0 0 nil false', 'no resource cards: the part says so');
  ok(!unlinked.widgets.some((w) => w.role === 'resources'), 'a host without the call: no resources part');

  const linked = run('linked', CASES.linked);
  const graph = linked.widgets.find((w) => w.role === 'graph');
  ok(graph?.type === 'GraphView' && graph.edges === 1 && graph.items >= 2, 'tasks with links: a graph with its edge and tasks');
  ok(linked.widgets.some((w) => w.column === 'open' && w.work >= 1), 'a task in progress is named for the work column');

  const records = run('records', CASES.records);
  ok(records.lines('row-morning').slice(0, 3).join(';') === 'records | Record of 2027-01-02: agents 5;'
    + 'records | Record of 2027-01-02: decisions 7;note | a line',
  'the morning report opens with the records of the newest day told within the last day');
  // a test of this repository holds no word of another language: the Russian one is told by its letters and figures
  const [en, ru = ''] = (records.lines('worded-morning')[0] || '').split(' | ');
  ok(records.lines('worded-morning').length === 1 && en === 'Record of 2027-01-02: decisions 7'
    && /[^\x00-\x7f]/.test(ru) && /2027-01-02: \S+ 7 \(\S+: 6, 2027-01-01\)$/.test(ru),
    `a record is said in the app's language, one of an unknown measure as written (${records.lines('worded-morning')})`);
  const feeds = ['row-journal', 'row-whatsnew', 'row-action'].map((key) => records.lines(key));
  ok(feeds.every((rows) => rows.includes('note | a line') && !rows.some((row) => row.startsWith('records'))),
    'and a records line is not news a second time');
  const stale = run('stale', CASES.stale);
  ok(stale.lines('row-morning')[0] === 'note | a line', 'a record written more than a day ago is not told');
}

done();
